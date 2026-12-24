import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

const args = process.argv.slice(2)
let outPath = null
let strict = false
const positional = []
for (let i = 0; i < args.length; i += 1) {
  const arg = args[i]
  if (arg === "--out") {
    outPath = args[i + 1] ?? null
    i += 1
  } else if (arg === "--strict") {
    strict = true
  } else {
    positional.push(arg)
  }
}

const rawTag = positional[0]
if (!rawTag) {
  console.error(
    "Usage: extract-fork-release-notes.mjs <vX.Y.Z-N> [--out <path>] [--strict]"
  )
  process.exit(1)
}

const bareVersion = rawTag.startsWith("v") ? rawTag.slice(1) : rawTag
const changelogPath = path.join(ROOT, "FORK_CHANGELOG.md")
const rawChangelog = fs.readFileSync(changelogPath, "utf8")
const content = rawChangelog.replace(/\r\n/g, "\n")

const escapedVersion = bareVersion.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
const headingRegex = new RegExp(`^## v${escapedVersion}(?:$|\\s).*$`, "m")
const match = headingRegex.exec(content)

let notes = ""
if (match) {
  const bodyStart = match.index + match[0].length
  const rest = content.slice(bodyStart).replace(/^\n+/, "")
  const endMatch = /\n## v\d/.exec(rest)
  notes = (endMatch ? rest.slice(0, endMatch.index) : rest).trim()
  // Strip a trailing horizontal rule used as a separator before the next section.
  notes = notes.replace(/\n+---\s*$/, "").trim()
}

if (!notes) {
  if (strict) {
    console.error(
      `Missing or empty release notes section for v${bareVersion} in FORK_CHANGELOG.md`
    )
    process.exit(1)
  }
  notes = `Codeg personal fork release v${bareVersion}.\n`
} else {
  notes = `${notes}\n`
}

if (outPath) {
  fs.mkdirSync(path.dirname(outPath), { recursive: true })
  fs.writeFileSync(outPath, notes, "utf8")
} else {
  process.stdout.write(notes)
}
