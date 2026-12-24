import fs from "node:fs"
import path from "node:path"
import { execFileSync } from "node:child_process"
import { fileURLToPath, pathToFileURL } from "node:url"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

// Scheme A: `<MAJOR>.<MINOR>.<PATCH>-<BUILD>` (e.g. `0.59.0-1`, `0.59.0-2`),
// where BUILD >= 1 with no leading zeroes. Bare `X.Y.Z` is reserved for
// upstream tags so Git tags never collide and SemVer ordering never inverts
// (`0.59.0-1 < 0.59.0-2 < ... < 0.59.0-10 < 0.59.1-1`).
export const FORK_VERSION_RE =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)-[1-9]\d*$/
export const UPSTREAM_VERSION_RE =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/

function fail(message) {
  throw new Error(message)
}

export function normalizeForkVersion(raw, label = "version") {
  const cleaned = String(raw ?? "")
    .trim()
    .replace(/^v/, "")
  if (!FORK_VERSION_RE.test(cleaned)) {
    fail(
      `Invalid ${label} "${raw}" (expected Scheme A <X.Y.Z-N> with N >= 1 and no leading zeroes, e.g. 0.59.0-1; bare X.Y.Z is reserved for upstream tags)`
    )
  }
  return cleaned
}

export function normalizeUpstreamVersion(raw, label = "upstream version") {
  const cleaned = String(raw ?? "")
    .trim()
    .replace(/^v/, "")
  if (!UPSTREAM_VERSION_RE.test(cleaned)) {
    fail(
      `Invalid ${label} "${raw}" (expected bare SemVer <U.V.W> without leading zeroes, e.g. 0.59.0)`
    )
  }
  return cleaned
}

export function parseArgs(argv) {
  let nextVersionRaw = null
  let upstreamVersionRaw = null

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === "--upstream") {
      const value = argv[i + 1]
      if (!value) fail("Missing value after --upstream")
      upstreamVersionRaw = value
      i += 1
    } else if (arg.startsWith("--upstream=")) {
      upstreamVersionRaw = arg.slice("--upstream=".length)
    } else if (arg.startsWith("-")) {
      fail(`Unknown option: ${arg}`)
    } else if (!nextVersionRaw) {
      nextVersionRaw = arg
    } else {
      fail(`Unexpected extra argument: ${arg}`)
    }
  }

  if (!nextVersionRaw) {
    fail(
      "Usage: node scripts/bump-fork-version.mjs <X.Y.Z-N> [--upstream <U.V.W>]"
    )
  }

  return {
    version: normalizeForkVersion(nextVersionRaw, "version"),
    upstreamVersion: upstreamVersionRaw
      ? normalizeUpstreamVersion(upstreamVersionRaw, "upstream version")
      : null,
  }
}

function readUtf8NoBom(rootDir, relPath) {
  const fullPath = path.join(rootDir, relPath)
  const buf = fs.readFileSync(fullPath)
  if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    fail(`UTF-8 BOM detected in ${relPath}`)
  }
  return buf.toString("utf8")
}

function writeUtf8NoBom(rootDir, relPath, content) {
  const fullPath = path.join(rootDir, relPath)
  fs.writeFileSync(fullPath, content, "utf8")
}

function resolveProductWorkspaceCrates(rootDir, cargoTomlText) {
  const wsMatch = cargoTomlText.match(/\[workspace\][\s\S]*?(?=\n\[|\s*$)/)
  if (!wsMatch) fail("src-tauri/Cargo.toml missing [workspace] section")
  const membersMatch = wsMatch[0].match(/members\s*=\s*\[([\s\S]*?)\]/)
  if (!membersMatch) {
    fail("src-tauri/Cargo.toml [workspace] missing members array")
  }
  const patterns = Array.from(membersMatch[1].matchAll(/"([^"]+)"/g)).map(
    (m) => m[1]
  )
  if (patterns.length === 0) {
    fail("src-tauri/Cargo.toml workspace members is empty")
  }

  const crateDirs = new Set()
  for (const pat of patterns) {
    if (pat === ".") {
      crateDirs.add("src-tauri")
    } else if (pat.endsWith("/*")) {
      const baseRel = path.posix.join("src-tauri", pat.slice(0, -2))
      const baseAbs = path.join(rootDir, baseRel)
      for (const entry of fs.readdirSync(baseAbs, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue
        const manifestRel = path.posix.join(baseRel, entry.name, "Cargo.toml")
        if (fs.existsSync(path.join(rootDir, manifestRel))) {
          crateDirs.add(path.posix.join(baseRel, entry.name))
        }
      }
    } else {
      crateDirs.add(path.posix.join("src-tauri", pat))
    }
  }

  const names = []
  for (const dirRel of crateDirs) {
    const manifestRel = path.posix.join(dirRel, "Cargo.toml")
    const raw = readUtf8NoBom(rootDir, manifestRel)
    const pkgSection = raw.match(/\[package\][\s\S]*?(?=\n\[|\s*$)/)
    const nameMatch = pkgSection?.[0].match(/^name\s*=\s*"([^"]+)"/m)
    if (!nameMatch) fail(`${manifestRel} missing [package].name`)
    if (/^version\.workspace\s*=\s*true\b/m.test(pkgSection[0])) {
      names.push(nameMatch[1])
    }
  }
  if (names.length === 0) {
    fail("No workspace-versioned crates resolved from src-tauri/Cargo.toml")
  }
  return names.sort()
}

function replaceOnce(text, pattern, replacement, label) {
  let hits = 0
  const updated = text.replace(pattern, (...args) => {
    hits += 1
    if (hits > 1) return args[0]
    return typeof replacement === "function"
      ? replacement(...args)
      : replacement
  })
  if (hits === 0) {
    fail(`Could not locate ${label}`)
  }
  if (hits > 1) {
    fail(`Ambiguous match (${hits} hits) for ${label}`)
  }
  return updated
}

function updatePackageJson(rootDir, version, upstreamVersion) {
  const relPath = "package.json"
  let content = readUtf8NoBom(rootDir, relPath)
  content = replaceOnce(
    content,
    /^(\s*"version":\s*)"([^"]+)"(,?\r?\n)/m,
    (_, prefix, _old, suffix) => `${prefix}"${version}"${suffix}`,
    "package.json version"
  )
  if (upstreamVersion) {
    content = replaceOnce(
      content,
      /^(\s*"upstreamVersion":\s*)"([^"]+)"(,?\r?\n)/m,
      (_, prefix, _old, suffix) => `${prefix}"${upstreamVersion}"${suffix}`,
      "package.json upstreamVersion"
    )
  }
  const parsed = JSON.parse(content)
  if (parsed.version !== version) {
    fail("package.json version update verification failed")
  }
  if (upstreamVersion && parsed.upstreamVersion !== upstreamVersion) {
    fail("package.json upstreamVersion update verification failed")
  }
  writeUtf8NoBom(rootDir, relPath, content)
}

function updateTauriConf(rootDir, version) {
  const relPath = "src-tauri/tauri.conf.json"
  const raw = readUtf8NoBom(rootDir, relPath)
  const updated = replaceOnce(
    raw,
    /^(\s*"version":\s*)"([^"]+)"(,?\r?\n)/m,
    (_, prefix, _old, suffix) => `${prefix}"${version}"${suffix}`,
    "src-tauri/tauri.conf.json version"
  )
  const parsed = JSON.parse(updated)
  if (parsed.version !== version) {
    fail("src-tauri/tauri.conf.json version update verification failed")
  }
  writeUtf8NoBom(rootDir, relPath, updated)
}

function updateCargoToml(rootDir, version) {
  const relPath = "src-tauri/Cargo.toml"
  const raw = readUtf8NoBom(rootDir, relPath)
  const updated = replaceOnce(
    raw,
    /(\[workspace\.package\](?:\r?\n(?!\[)[^\r\n]*)*?\r?\nversion\s*=\s*)"([^"]+)"/,
    (_, prefix) => `${prefix}"${version}"`,
    "src-tauri/Cargo.toml [workspace.package].version"
  )
  writeUtf8NoBom(rootDir, relPath, updated)
}

function updateCargoLock(rootDir, version) {
  const cargoToml = readUtf8NoBom(rootDir, "src-tauri/Cargo.toml")
  const workspaceCrates = resolveProductWorkspaceCrates(rootDir, cargoToml)
  const relPath = "src-tauri/Cargo.lock"
  let content = readUtf8NoBom(rootDir, relPath)
  for (const crateName of workspaceCrates) {
    const escaped = crateName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    const re = new RegExp(
      `(\\[\\[package\\]\\]\\r?\\nname = "${escaped}"\\r?\\nversion = )"([^"]+)"`,
      "gm"
    )
    content = replaceOnce(
      content,
      re,
      (_, prefix) => `${prefix}"${version}"`,
      `Cargo.lock crate ${crateName}`
    )
  }
  writeUtf8NoBom(rootDir, relPath, content)
}

function updateUpstreamMetadata(rootDir, upstreamVersion) {
  const tsPath = "src/lib/fork-metadata.ts"
  const tsRaw = readUtf8NoBom(rootDir, tsPath)
  const tsUpdated = replaceOnce(
    tsRaw,
    /(FORK_UPSTREAM_BASE_VERSION\s*=\s*)"([^"]+)"/,
    (_, prefix) => `${prefix}"${upstreamVersion}"`,
    "src/lib/fork-metadata.ts FORK_UPSTREAM_BASE_VERSION"
  )
  writeUtf8NoBom(rootDir, tsPath, tsUpdated)

  const rsPath = "src-tauri/src/update/version.rs"
  const rsRaw = readUtf8NoBom(rootDir, rsPath)
  const rsUpdated = replaceOnce(
    rsRaw,
    /(pub const FORK_UPSTREAM_BASE_VERSION:\s*&str\s*=\s*)"([^"]+)"/,
    (_, prefix) => `${prefix}"${upstreamVersion}"`,
    "src-tauri/src/update/version.rs FORK_UPSTREAM_BASE_VERSION"
  )
  writeUtf8NoBom(rootDir, rsPath, rsUpdated)
}

export function bumpForkVersion({
  rootDir = ROOT,
  version,
  upstreamVersion = null,
  verify = true,
}) {
  const normalizedVersion = normalizeForkVersion(version, "version")
  const normalizedUpstream = upstreamVersion
    ? normalizeUpstreamVersion(upstreamVersion, "upstream version")
    : null

  updatePackageJson(rootDir, normalizedVersion, normalizedUpstream)
  updateTauriConf(rootDir, normalizedVersion)
  updateCargoToml(rootDir, normalizedVersion)
  updateCargoLock(rootDir, normalizedVersion)
  if (normalizedUpstream) {
    updateUpstreamMetadata(rootDir, normalizedUpstream)
  }

  if (verify) {
    execFileSync(
      process.execPath,
      [path.join(rootDir, "scripts/verify-fork-metadata.mjs")],
      { stdio: "inherit" }
    )
  }
}

function main() {
  try {
    const { version, upstreamVersion } = parseArgs(process.argv.slice(2))
    bumpForkVersion({ rootDir: ROOT, version, upstreamVersion, verify: true })
  } catch (err) {
    console.error(`FAIL: ${err instanceof Error ? err.message : String(err)}`)
    process.exit(1)
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  main()
}
