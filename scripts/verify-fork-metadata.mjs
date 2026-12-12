import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

const WORKSPACE_CRATES = [
  "codeg",
  "codeg-acp",
  "codeg-base",
  "codeg-cli",
  "codeg-computer-helper",
  "codeg-core",
  "codeg-db-schema",
  "codeg-extension",
  "codeg-harness",
  "codeg-history",
  "codeg-macros",
  "codeg-mcp",
  "codeg-personal-agent",
  "codeg-protocol",
  "codeg-work",
]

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

const lockBlocks = cargoLock.split(/\r?\n\r?\n/)
for (const crateName of WORKSPACE_CRATES) {
  const block = lockBlocks.find((b) =>
    new RegExp(`^name = "${crateName}"$`, "m").test(b)
  )
  assert(block, `Cargo.lock missing package entry for ${crateName}`)
  assert(
    new RegExp(`^version = "${appVersion}"$`, "m").test(block),
    `Cargo.lock crate ${crateName} is not at version ${appVersion}`
  )
}

// 2. Verify upstreamVersion alignment across JS and Rust
const upstreamVersion = pkg.upstreamVersion
assert(
  typeof upstreamVersion === "string" && upstreamVersion.length > 0,
  "package.json missing upstreamVersion"
)

const forkMetaTs = readUtf8NoBom("src/lib/fork-metadata.ts")
const tsUpstreamMatch = forkMetaTs.match(
  /FORK_UPSTREAM_BASE_VERSION\s*=\s*"([^"]+)"/
)
assert(
  tsUpstreamMatch && tsUpstreamMatch[1] === upstreamVersion,
  `src/lib/fork-metadata.ts FORK_UPSTREAM_BASE_VERSION !== ${upstreamVersion}`
)

const versionRs = readUtf8NoBom("src-tauri/src/update/version.rs")
const rsUpstreamMatch = versionRs.match(
  /FORK_UPSTREAM_BASE_VERSION:\s*&str\s*=\s*"([^"]+)"/
)
assert(
  rsUpstreamMatch && rsUpstreamMatch[1] === upstreamVersion,
  `src-tauri/src/update/version.rs FORK_UPSTREAM_BASE_VERSION !== ${upstreamVersion}`
)

// 3. Verify 10-locale parity and UTF-8 without BOM
const msgDir = path.join(ROOT, "src/i18n/messages")
const entries = fs.readdirSync(msgDir)
const locales = entries.filter((f) => f.endsWith(".json")).sort()
assert(
  locales.length === 10,
  `Expected 10 locale files, got ${locales.length}`
)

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

// 4. Optional tag parity check (`--tag vX.Y.Z`)
const tagFlagIdx = process.argv.indexOf("--tag")
if (tagFlagIdx !== -1) {
  const tagArg = process.argv[tagFlagIdx + 1]
  assert(tagArg, "Missing value after --tag")
  const normalizedTag = tagArg.startsWith("v") ? tagArg.slice(1) : tagArg
  assert(
    normalizedTag === appVersion,
    `Git tag (${tagArg}) does not match app version (${appVersion})`
  )
}

console.log(
  `OK: version=${appVersion}, upstreamBase=${upstreamVersion}, ${WORKSPACE_CRATES.length} crates, ${locales.length} locales verified`
)
