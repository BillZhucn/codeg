import fs from "node:fs"
import path from "node:path"
import { execFileSync } from "node:child_process"
import { fileURLToPath } from "node:url"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

function resolveProductWorkspaceCrates(cargoTomlText) {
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

  const names = []
  for (const dirRel of crateDirs) {
    const manifestRel = path.posix.join(dirRel, "Cargo.toml")
    const raw = readUtf8NoBom(manifestRel)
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

const VERSION_RE = /^\d+\.\d+\.\d+(-rc\.\d+)?$/

function fail(message) {
  console.error(`FAIL: ${message}`)
  process.exit(1)
}

function normalizeVersion(raw, label) {
  const cleaned = raw.trim().replace(/^v/, "")
  if (!VERSION_RE.test(cleaned)) {
    fail(`Invalid ${label} "${raw}" (expected X.Y.Z or X.Y.Z-rc.N)`)
  }
  return cleaned
}

function parseArgs(argv) {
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
      "Usage: node scripts/bump-fork-version.mjs <X.Y.Z> [--upstream <U.V.W>]"
    )
  }

  return {
    version: normalizeVersion(nextVersionRaw, "version"),
    upstreamVersion: upstreamVersionRaw
      ? normalizeVersion(upstreamVersionRaw, "upstream version")
      : null,
  }
}

function readUtf8NoBom(relPath) {
  const fullPath = path.join(ROOT, relPath)
  const buf = fs.readFileSync(fullPath)
  if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    fail(`UTF-8 BOM detected in ${relPath}`)
  }
  return buf.toString("utf8")
}

function writeUtf8NoBom(relPath, content) {
  const fullPath = path.join(ROOT, relPath)
  fs.writeFileSync(fullPath, content, "utf8")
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

function updatePackageJson(version, upstreamVersion) {
  const relPath = "package.json"
  let content = readUtf8NoBom(relPath)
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
    fail(`package.json version update verification failed`)
  }
  if (upstreamVersion && parsed.upstreamVersion !== upstreamVersion) {
    fail(`package.json upstreamVersion update verification failed`)
  }
  writeUtf8NoBom(relPath, content)
}

function updateTauriConf(version) {
  const relPath = "src-tauri/tauri.conf.json"
  const raw = readUtf8NoBom(relPath)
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
  writeUtf8NoBom(relPath, updated)
}

function updateCargoToml(version) {
  const relPath = "src-tauri/Cargo.toml"
  const raw = readUtf8NoBom(relPath)
  const updated = replaceOnce(
    raw,
    /(\[workspace\.package\](?:\r?\n(?!\[)[^\r\n]*)*?\r?\nversion\s*=\s*)"([^"]+)"/,
    (_, prefix) => `${prefix}"${version}"`,
    "src-tauri/Cargo.toml [workspace.package].version"
  )
  writeUtf8NoBom(relPath, updated)
}

function updateCargoLock(version) {
  const cargoToml = readUtf8NoBom("src-tauri/Cargo.toml")
  const workspaceCrates = resolveProductWorkspaceCrates(cargoToml)
  const relPath = "src-tauri/Cargo.lock"
  let content = readUtf8NoBom(relPath)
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
  writeUtf8NoBom(relPath, content)
}

function updateUpstreamMetadata(upstreamVersion) {
  const tsPath = "src/lib/fork-metadata.ts"
  const tsRaw = readUtf8NoBom(tsPath)
  const tsUpdated = replaceOnce(
    tsRaw,
    /(FORK_UPSTREAM_BASE_VERSION\s*=\s*)"([^"]+)"/,
    (_, prefix) => `${prefix}"${upstreamVersion}"`,
    "src/lib/fork-metadata.ts FORK_UPSTREAM_BASE_VERSION"
  )
  writeUtf8NoBom(tsPath, tsUpdated)

  const rsPath = "src-tauri/src/update/version.rs"
  const rsRaw = readUtf8NoBom(rsPath)
  const rsUpdated = replaceOnce(
    rsRaw,
    /(pub const FORK_UPSTREAM_BASE_VERSION:\s*&str\s*=\s*)"([^"]+)"/,
    (_, prefix) => `${prefix}"${upstreamVersion}"`,
    "src-tauri/src/update/version.rs FORK_UPSTREAM_BASE_VERSION"
  )
  writeUtf8NoBom(rsPath, rsUpdated)
}

const { version, upstreamVersion } = parseArgs(process.argv.slice(2))

updatePackageJson(version, upstreamVersion)
updateTauriConf(version)
updateCargoToml(version)
updateCargoLock(version)
if (upstreamVersion) {
  updateUpstreamMetadata(upstreamVersion)
}

execFileSync(
  process.execPath,
  [path.join(ROOT, "scripts/verify-fork-metadata.mjs")],
  { stdio: "inherit" }
)
