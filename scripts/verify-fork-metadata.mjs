import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

function resolveWorkspaceCrates(cargoTomlText) {
  const wsMatch = cargoTomlText.match(/\[workspace\][\s\S]*?(?=\n\[|\s*$)/)
  assert(wsMatch, "src-tauri/Cargo.toml missing [workspace] section")
  const membersMatch = wsMatch[0].match(/members\s*=\s*\[([\s\S]*?)\]/)
  assert(membersMatch, "src-tauri/Cargo.toml [workspace] missing members array")
  const patterns = Array.from(membersMatch[1].matchAll(/"([^"]+)"/g)).map(
    (m) => m[1]
  )
  assert(patterns.length > 0, "src-tauri/Cargo.toml workspace members is empty")

  const crateDirs = new Set()
  for (const pat of patterns) {
    if (pat === ".") {
      crateDirs.add("src-tauri")
    } else if (pat.endsWith("/*")) {
      const baseRel = path.posix.join("src-tauri", pat.slice(0, -2))
      const baseAbs = path.join(ROOT, baseRel)
      for (const entry of fs.readdirSync(baseAbs, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue
        const manifestRel = path.posix.join(baseRel, entry.name, "Cargo.toml")
        if (fs.existsSync(path.join(ROOT, manifestRel))) {
          crateDirs.add(path.posix.join(baseRel, entry.name))
        }
      }
    } else {
      crateDirs.add(path.posix.join("src-tauri", pat))
    }
  }

  const crates = []
  for (const dirRel of crateDirs) {
    const manifestRel = path.posix.join(dirRel, "Cargo.toml")
    const raw = readUtf8NoBom(manifestRel)
    const pkgSection = raw.match(/\[package\][\s\S]*?(?=\n\[|\s*$)/)
    const nameMatch = pkgSection?.[0].match(/^name\s*=\s*"([^"]+)"/m)
    assert(nameMatch, `${manifestRel} missing [package].name`)
    const inheritsWorkspaceVersion = /^version\.workspace\s*=\s*true\b/m.test(
      pkgSection[0]
    )
    const explicitVersionMatch = pkgSection[0].match(
      /^version\s*=\s*"([^"]+)"/m
    )
    assert(
      inheritsWorkspaceVersion !== Boolean(explicitVersionMatch),
      `${manifestRel} must declare either version.workspace = true or an explicit [package].version`
    )
    crates.push({
      name: nameMatch[1],
      manifestRel,
      inheritsWorkspaceVersion,
      explicitVersion: explicitVersionMatch ? explicitVersionMatch[1] : null,
    })
  }
  return crates.sort((a, b) => a.name.localeCompare(b.name))
}

function fail(message) {
  console.error(`FAIL: ${message}`)
  process.exit(1)
}

function assert(condition, message) {
  if (!condition) fail(message)
}

function readUtf8NoBom(relPath) {
  const fullPath = path.join(ROOT, relPath)
  const buf = fs.readFileSync(fullPath)
  if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    fail(`UTF-8 BOM detected in ${relPath}`)
  }
  return buf.toString("utf8")
}

function collectKeys(obj, prefix = "") {
  const keys = []
  for (const [k, v] of Object.entries(obj)) {
    const next = prefix ? `${prefix}.${k}` : k
    if (v !== null && typeof v === "object" && !Array.isArray(v)) {
      keys.push(...collectKeys(v, next))
    } else {
      keys.push(next)
    }
  }
  return keys
}

// 1. Verify app/crate versions across package.json, tauri.conf.json, Cargo.*
// Scheme A (`<X.Y.Z-N>`, e.g. `0.59.0-1`) is required for all new fork releases;
// `0.56.2` is the final pre-Scheme-A version kept until the next release bump.
const FORK_SCHEME_A_VERSION_RE =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)-[1-9]\d*$/
const UPSTREAM_BARE_VERSION_RE =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/
const LEGACY_PRE_SCHEME_A_VERSIONS = new Set(["0.56.2"])

const pkg = JSON.parse(readUtf8NoBom("package.json"))
const tauri = JSON.parse(readUtf8NoBom("src-tauri/tauri.conf.json"))
const cargoToml = readUtf8NoBom("src-tauri/Cargo.toml")
const cargoLock = readUtf8NoBom("src-tauri/Cargo.lock")

const appVersion = pkg.version
assert(
  typeof appVersion === "string" && appVersion.length > 0,
  "package.json missing valid version"
)
assert(
  FORK_SCHEME_A_VERSION_RE.test(appVersion) ||
    LEGACY_PRE_SCHEME_A_VERSIONS.has(appVersion),
  `package.json version (${appVersion}) must use Scheme A <X.Y.Z-N> (e.g. 0.59.0-1) without bare upstream SemVer`
)
assert(
  tauri.version === appVersion,
  `tauri.conf.json version (${tauri.version}) !== package.json (${appVersion})`
)

const workspaceSection = cargoToml.match(
  /\[workspace\.package\][\s\S]*?^version\s*=\s*"([^"]+)"/m
)
assert(
  workspaceSection && workspaceSection[1] === appVersion,
  `src-tauri/Cargo.toml [workspace.package].version !== ${appVersion}`
)

const WORKSPACE_CRATES = resolveWorkspaceCrates(cargoToml)
assert(WORKSPACE_CRATES.length > 0, "No workspace crates resolved")

const lockBlocks = cargoLock.split(/\r?\n\r?\n/)
for (const crate of WORKSPACE_CRATES) {
  const expectedVersion = crate.inheritsWorkspaceVersion
    ? appVersion
    : crate.explicitVersion
  const block = lockBlocks.find((b) =>
    new RegExp(`^name = "${crate.name}"$`, "m").test(b)
  )
  assert(block, `Cargo.lock missing package entry for ${crate.name}`)
  assert(
    new RegExp(`^version = "${expectedVersion}"$`, "m").test(block),
    `Cargo.lock crate ${crate.name} is not at expected version ${expectedVersion}`
  )
}

// 2. Verify upstreamVersion alignment across JS and Rust
const upstreamVersion = pkg.upstreamVersion
assert(
  typeof upstreamVersion === "string" &&
    UPSTREAM_BARE_VERSION_RE.test(upstreamVersion),
  `package.json upstreamVersion (${upstreamVersion}) must be bare SemVer <U.V.W>`
)

const forkMetaTs = readUtf8NoBom("src/lib/fork-metadata.ts")
const tsUpstreamMatch = forkMetaTs.match(
  /FORK_UPSTREAM_BASE_VERSION\s*=\s*"([^"]+)"/
)
assert(
  tsUpstreamMatch && tsUpstreamMatch[1] === upstreamVersion,
  `src/lib/fork-metadata.ts FORK_UPSTREAM_BASE_VERSION !== ${upstreamVersion}`
)

const FORK_MANIFEST_URL =
  "https://github.com/BillZhucn/codeg/releases/latest/download/latest.json"

assert(
  tauri.bundle?.createUpdaterArtifacts === true,
  "src-tauri/tauri.conf.json bundle.createUpdaterArtifacts must be true"
)

const tauriPubkey = tauri.plugins?.updater?.pubkey
assert(
  typeof tauriPubkey === "string" && tauriPubkey.trim().length > 0,
  "src-tauri/tauri.conf.json plugins.updater.pubkey must be non-empty"
)

const verifyRs = readUtf8NoBom("src-tauri/src/update/verify.rs")
const verifyPubkeyMatch = verifyRs.match(
  /const\s+TAURI_PUBKEY_B64:\s*&str\s*=\s*"([^"]+)"/
)
assert(
  verifyPubkeyMatch && verifyPubkeyMatch[1] === tauriPubkey,
  "src-tauri/src/update/verify.rs TAURI_PUBKEY_B64 !== tauri.conf.json plugins.updater.pubkey"
)

const tauriEndpoints = tauri.plugins?.updater?.endpoints
assert(
  Array.isArray(tauriEndpoints) && tauriEndpoints.includes(FORK_MANIFEST_URL),
  `src-tauri/tauri.conf.json plugins.updater.endpoints must include ${FORK_MANIFEST_URL}`
)

const versionRs = readUtf8NoBom("src-tauri/src/update/version.rs")
const rsUpstreamMatch = versionRs.match(
  /FORK_UPSTREAM_BASE_VERSION:\s*&str\s*=\s*"([^"]+)"/
)
assert(
  rsUpstreamMatch && rsUpstreamMatch[1] === upstreamVersion,
  `src-tauri/src/update/version.rs FORK_UPSTREAM_BASE_VERSION !== ${upstreamVersion}`
)

const rsManifestMatch = versionRs.match(
  /UPDATE_MANIFEST_URL:\s*&str\s*=\s*"([^"]+)"/
)
assert(
  rsManifestMatch && rsManifestMatch[1] === FORK_MANIFEST_URL,
  `src-tauri/src/update/version.rs UPDATE_MANIFEST_URL !== ${FORK_MANIFEST_URL}`
)

// 3. Verify 10-locale parity and UTF-8 without BOM
const msgDir = path.join(ROOT, "src/i18n/messages")
const entries = fs.readdirSync(msgDir)
const locales = entries.filter((f) => f.endsWith(".json")).sort()
assert(locales.length === 10, `Expected 10 locale files, got ${locales.length}`)

let enKeys = null
const localeKeys = new Map()
for (const file of locales) {
  const parsed = JSON.parse(readUtf8NoBom(`src/i18n/messages/${file}`))
  const keys = collectKeys(parsed).sort()
  localeKeys.set(file, keys)
  if (file === "en.json") enKeys = keys
}
assert(enKeys !== null, "Missing en.json")

for (const [file, keys] of localeKeys.entries()) {
  if (file === "en.json") continue
  const missing = enKeys.filter((k) => !keys.includes(k))
  const extra = keys.filter((k) => !enKeys.includes(k))
  const detail = `missing=[${missing.join(",")}] extra=[${extra.join(",")}]`
  assert(
    missing.length === 0 && extra.length === 0,
    `Locale ${file} key mismatch: ${detail}`
  )
}

// 4. Verify AGENTS.md byte budget and extracted maintenance handbook
const AGENTS_MD_MAX_BYTES = 20 * 1024
const agentsMd = readUtf8NoBom("AGENTS.md")
const agentsMdBytes = Buffer.byteLength(agentsMd, "utf8")
assert(
  agentsMdBytes <= AGENTS_MD_MAX_BYTES,
  `AGENTS.md is ${agentsMdBytes} bytes, exceeding ${AGENTS_MD_MAX_BYTES}-byte limit; keep detailed runbooks in docs/fork-maintenance.md`
)
readUtf8NoBom("docs/fork-maintenance.md")
assert(
  agentsMd.includes("docs/fork-maintenance.md"),
  "AGENTS.md must reference docs/fork-maintenance.md"
)

// Upstream syncs can reintroduce schedules and tag triggers even when their
// jobs have repository guards. Keep only the personal fork's entry points.
const expectedWorkflows = [
  "fork-acp-autopromote.yml",
  "fork-acp-verify.yml",
  "fork-release.yml",
  "fork-test.yml",
]
const workflows = fs
  .readdirSync(path.join(ROOT, ".github", "workflows"), { withFileTypes: true })
  .filter((entry) => /\.ya?ml$/i.test(entry.name))
assert(
  workflows.length === expectedWorkflows.length &&
    workflows.every(
      (entry) => entry.isFile() && expectedWorkflows.includes(entry.name)
    ),
  `Expected .github/workflows to contain ${expectedWorkflows.join(", ")}. Found ${workflows.map((entry) => entry.name).join(", ")}`
)

// 5. Optional tag parity check (`--tag vX.Y.Z-N`)
const tagFlagIdx = process.argv.indexOf("--tag")
if (tagFlagIdx !== -1) {
  const tagArg = process.argv[tagFlagIdx + 1]
  assert(tagArg, "Missing value after --tag")
  const normalizedTag = tagArg.startsWith("v") ? tagArg.slice(1) : tagArg
  assert(
    FORK_SCHEME_A_VERSION_RE.test(normalizedTag),
    `Git tag (${tagArg}) must use Scheme A <vX.Y.Z-N> (e.g. v0.59.0-1)`
  )
  assert(
    normalizedTag === appVersion,
    `Git tag (${tagArg}) does not match app version (${appVersion})`
  )
}

console.log(
  `OK: version=${appVersion}, upstreamBase=${upstreamVersion}, ${WORKSPACE_CRATES.length} crates, ${locales.length} locales, AGENTS.md=${agentsMdBytes}B verified`
)
