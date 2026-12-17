import fs from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"

function trimLeadingV(value) {
  const trimmed = String(value ?? "").trim()
  return trimmed.startsWith("v") || trimmed.startsWith("V")
    ? trimmed.slice(1)
    : trimmed
}

export function parseSignedVersionFromTauriSig(sigB64) {
  const trimmed = String(sigB64 ?? "").trim()
  if (!trimmed) {
    throw new Error("Tauri signature is empty")
  }
  const decoded = Buffer.from(trimmed, "base64").toString("utf8")
  const lines = decoded
    .replace(/\r\n/g, "\n")
    .split("\n")
    .filter((line) => line.length > 0)

  if (
    lines.length < 4 ||
    !lines[0].startsWith("untrusted comment:") ||
    !lines[2].startsWith("trusted comment:")
  ) {
    throw new Error("Invalid Tauri minisign signature format")
  }

  const trustedFields = lines[2]
    .slice("trusted comment:".length)
    .trim()
    .split("\t")
  const versionField = trustedFields.find((field) =>
    field.startsWith("version:")
  )
  if (!versionField) {
    throw new Error(
      "Tauri signature trusted comment is missing the signed version:<v> field"
    )
  }

  const signedVersion = trimLeadingV(versionField.slice("version:".length))
  if (!signedVersion) {
    throw new Error("Tauri signature trusted comment contains an empty version")
  }
  return signedVersion
}

export function buildUpdaterManifest({
  version,
  tag,
  repo,
  installerFilename,
  signatureB64,
  notes = "",
  pubDate = new Date().toISOString(),
}) {
  const normalizedVersion = trimLeadingV(version)
  if (!normalizedVersion) {
    throw new Error("Manifest version must be non-empty")
  }

  const cleanTag = String(tag ?? "").trim()
  if (!cleanTag) {
    throw new Error("Manifest tag must be non-empty")
  }

  const cleanRepo = String(repo ?? "")
    .trim()
    .replace(/^\/+|\/+$/g, "")
  if (!cleanRepo) {
    throw new Error("Manifest repository must be non-empty")
  }

  const cleanFilename = path.basename(String(installerFilename ?? "").trim())
  if (!cleanFilename) {
    throw new Error("Installer filename must be non-empty")
  }

  const cleanSignature = String(signatureB64 ?? "").trim()
  const signedVersion = trimLeadingV(
    parseSignedVersionFromTauriSig(cleanSignature)
  )
  if (signedVersion !== normalizedVersion) {
    throw new Error(
      `Signature trusted comment version (${signedVersion}) does not match release version (${normalizedVersion})`
    )
  }

  const url = `https://github.com/${cleanRepo}/releases/download/${encodeURIComponent(cleanTag)}/${encodeURIComponent(cleanFilename)}`

  return {
    version: normalizedVersion,
    notes: String(notes ?? "").trim(),
    pub_date: String(pubDate ?? new Date().toISOString()).trim(),
    platforms: {
      "windows-x86_64": {
        signature: cleanSignature,
        url,
      },
      "windows-x86_64-nsis": {
        signature: cleanSignature,
        url,
      },
    },
  }
}

function parseCliArgs(argv) {
  const opts = {}
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i]
    if (!key.startsWith("--")) {
      throw new Error(`Unexpected positional argument: ${key}`)
    }
    const val = argv[i + 1]
    if (val === undefined) {
      throw new Error(`Missing value after ${key}`)
    }
    opts[key.slice(2)] = val
    i += 1
  }
  return opts
}

function main() {
  const opts = parseCliArgs(process.argv.slice(2))
  const required = ["version", "tag", "repo", "installer", "signature", "out"]
  for (const name of required) {
    if (!opts[name]) {
      throw new Error(
        `Missing required option --${name}. Usage: generate-fork-updater-manifest.mjs --version <v> --tag <tag> --repo <owner/name> --installer <path> --signature <path> [--notes <path|text>] [--pub-date <iso>] --out <path>`
      )
    }
  }

  const signatureB64 = fs.readFileSync(opts.signature, "utf8")
  let notes = ""
  if (opts.notes) {
    notes = fs.existsSync(opts.notes)
      ? fs.readFileSync(opts.notes, "utf8")
      : opts.notes
  }

  const manifest = buildUpdaterManifest({
    version: opts.version,
    tag: opts.tag,
    repo: opts.repo,
    installerFilename: path.basename(opts.installer),
    signatureB64,
    notes,
    pubDate: opts["pub-date"],
  })

  fs.mkdirSync(path.dirname(opts.out), { recursive: true })
  fs.writeFileSync(opts.out, `${JSON.stringify(manifest, null, 2)}\n`, "utf8")
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  main()
}
