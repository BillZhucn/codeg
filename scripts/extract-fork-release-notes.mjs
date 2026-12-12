import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

const args = process.argv.slice(2)
const outIndex = args.indexOf("--out")
let outPath = null
if (outIndex !== -1) {
  outPath = args[outIndex + 1] ?? null
  args.splice(outIndex, 2)
}

const rawTag = args[0]
if (!rawTag) {
  console.error(
    "Usage: extract-fork-release-notes.mjs <vX.Y.Z> [--out <path>]"
  )
  process.exit(1)
}

const bareVersion = rawTag.startsWith("v") ? rawTag.slice(1) : rawTag
const changelogPath = path.join(ROOT, "FORK_CHANGELOG.md")
const rawChangelog = fs.readFileSync(changelogPath, "utf8")
const content = rawChangelog.replace(/\r\n/g, "\n")

const escapedVersion = bareVersion.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
const headingRegex = new RegExp(`^## v${escapedVersion}\\b.*$`, "m")
const match = headingRegex.exec(content)

let notes = ""
if (match) {
  const bodyStart = match.index + match[0].length
  const rest = content.slice(bodyStart).replace(/^\n+/, "")
  const endMatch = /\n(?:---\s*\n|## v\d)/.exec(rest)
  notes = (endMatch ? rest.slice(0, endMatch.index) : rest).trim()
}

if (!notes) {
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
