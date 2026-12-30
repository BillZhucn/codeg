import { liftShellWrapper } from "@/lib/activity/command"
import { buildQuotedMarkdown } from "@/lib/message-quote"
import { normalizeToolName } from "@/lib/tool-call-normalization"
import {
  countUnifiedDiffLineChanges,
  estimateChangedLineStats,
  splitNormalizedLines,
} from "@/lib/line-change-stats"

type ObjectLike = Record<string, unknown>

export interface PermissionFileChange {
  path: string
  oldText: string
  newText: string
  unifiedDiff?: string
  startLine?: number
}

export interface PermissionPlanEntry {
  text: string
  status: string | null
}

export interface PermissionAllowedPrompt {
  prompt: string
  tool: string
}

/**
 * One parameter of the tool call being approved, for the card's generic view
 * (an MCP tool's arguments, say). `path` is where it sits in the input — one
 * name, or a nested object's name and then the field's — kept as names, so a
 * field literally called `a.b` is never mistaken for `b` inside `a`. A string
 * `value` is the text as the tool gets it, line breaks included, anything else
 * its JSON.
 */
export interface PermissionInputField {
  path: string[]
  value: string
  multiline: boolean
}

export interface AntigravityAutoReviewInfo {
  decision: string | null
  mode: string | null
  trigger: string | null
}

export interface HighRiskGuardInfo {
  code: string | null
  reason: string
}

export type AntigravityRuleLabelKind =
  | "subcommand"
  | "command"
  | "exact"
  | "mcp_tool"
  | "mcp_server"
  | "file"
  | "directory"
  | "url"
  | "url_host"

export interface AntigravityRuleSuggestion {
  rule: string
  labelKind: AntigravityRuleLabelKind
}

export interface ParsedPermissionToolCall {
  title: string
  /**
   * Human-readable description from `_meta.claudeCode.title`
   * (claude-agent-acp ≥0.63; for Bash it is the model-authored `description`
   * input), else the hoisted `_meta.permission.title`. The permission path
   * carries the RAW serde spelling `_meta` — unlike tool parts, whose
   * `AcpEvent` field is named `meta`. Null when the agent supplied none; the
   * dialog then falls back to `title`.
   *
   * A meta heading that merely restates {@link command} is not used — see
   * {@link shellCommandLabel} for what replaces it and why.
   */
  description: string | null
  /**
   * The agent's stated REASON for asking, from `_meta.permission.description`
   * (codex-acp ≥1.7.0, hoisted onto the tool call by the backend). Distinct
   * from {@link description}, which names the ACTION; this says why it needs
   * approval. Null for every agent that sends no such block.
   */
  reason: string | null
  /**
   * `_meta.permission.defaultToNo` (claude-agent-acp ≥0.77.0, from the CLI's
   * SDK 0.3.268+ hint): this ask "must not be approvable by a stray
   * keystroke". The adapter already orders the reject options first; the
   * dialog additionally hands them the emphasis, so the one accent-coloured
   * button on the card is the decline rather than an approve.
   *
   * False for every agent that sends no such hint — the absence of the flag
   * must never read as "this ask is dangerous".
   */
  defaultToNo: boolean
  /**
   * The host a Claude Code sandbox asks to let a command reach —
   * claude-agent-acp's `SandboxNetworkAccess {host}` request, the CLI's
   * "Network request outside of sandbox". Read only when the request names
   * that tool in `_meta.claudeCode.toolName`, which the adapter leaves off a
   * request and the connection store copies over from the live call it is
   * about (`mergePermissionToolCallWithLiveInfo`); an input that merely has a
   * `host` is someone else's. Null for every other request.
   */
  networkHost: string | null
  normalizedKind: string
  command: string | null
  cwd: string | null
  fileChanges: PermissionFileChange[]
  additions: number
  deletions: number
  diffPreview: string | null
  planEntries: PermissionPlanEntry[]
  planExplanation: string | null
  planMarkdown: string | null
  allowedPrompts: PermissionAllowedPrompt[]
  modeTarget: string | null
  url: string | null
  query: string | null
  prompt: string | null
  contentText: string | null
  /**
   * Every parameter of the input, for the card's view when nothing above
   * applies — instead of the whole call as JSON, where a long text's line
   * breaks and quotes read as escapes. Nothing is left out or unwrapped: a
   * nested object's fields are listed under its key. Empty when the input is
   * not an object, is empty, or has too many fields to list (the JSON then).
   * The card keeps the whole request's JSON one click away beside it.
   */
  inputFields: PermissionInputField[]
  /**
   * Parameters of the input that are not already shown verbatim by the
   * structured sections above, so structured cards (command/diff/plan/web)
   * never silently drop extra flags such as `BypassSandbox` or `StartLine`.
   */
  extraInputFields: PermissionInputField[]
  /** The agent's one-line account of the call (Antigravity's `_meta.prompt`). */
  inputNote: string | null
  /** Antigravity 1.5.25+ `_meta.antigravity.autoReview` decision/mode/trigger. */
  autoReview: AntigravityAutoReviewInfo | null
  /** Codeg built-in high-risk guard notice (`_meta.codeg.highRiskGuard`). */
  highRiskGuard: HighRiskGuardInfo | null
  jsonPreview: string
}

/** Claude Code's name for a sandbox's network request (see `networkHost`). */
const SANDBOX_NETWORK_TOOL = "SandboxNetworkAccess"

const COMMAND_DIRECT_KEYS = [
  "command",
  "commandLine",
  "command_line",
  "CommandLine",
  "cmd",
  "script",
  "args",
  "argv",
  "command_args",
] as const

const CWD_KEYS = [
  "cwd",
  "Cwd",
  "workdir",
  "working_dir",
  "working_directory",
  "workingDirectory",
] as const

const HEADING_LABEL_KEYS = [
  "description",
  "Description",
  "toolSummary",
  "toolAction",
] as const

const FILE_PATH_KEYS = [
  "file_path",
  "filePath",
  "path",
  "Path",
  "notebook_path",
  "target_file",
  "targetFile",
  "TargetFile",
  "AbsolutePath",
  "absolute_path",
  "DirectoryPath",
  "SearchPath",
] as const

const DIRECT_EDIT_TEXT_KEYS = [
  "old_string",
  "oldString",
  "old_text",
  "oldText",
  "new_string",
  "newString",
  "new_text",
  "newText",
  "content",
  "text",
  "new_source",
  "start_line",
  "_start_line",
] as const

const EXPLICIT_DIFF_KEYS = [
  "patch",
  "diff",
  "unified_diff",
  "unifiedDiff",
] as const

const PLAN_LIST_KEYS = ["plan", "entries", "steps", "todos"] as const
const ALLOWED_PROMPTS_KEYS = ["allowedPrompts", "allowed_prompts"] as const
const MODE_TARGET_KEYS = [
  "mode_id",
  "modeId",
  "target_mode",
  "targetMode",
] as const

function isKeyInList(list: readonly string[], key: string): boolean {
  return list.includes(key)
}

function asObject(value: unknown): ObjectLike | null {
  if (!value) return null
  if (typeof value === "object" && !Array.isArray(value)) {
    return value as ObjectLike
  }
  if (typeof value !== "string") return null
  try {
    const parsed: unknown = JSON.parse(value)
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as ObjectLike)
      : null
  } catch {
    return null
  }
}

function asArray(value: unknown): unknown[] | null {
  return Array.isArray(value) ? value : null
}

function pickValue(
  record: ObjectLike | null,
  keys: readonly string[]
): unknown {
  if (!record) return null
  for (const key of keys) {
    if (!(key in record)) continue
    const value = record[key]
    if (value !== undefined && value !== null) return value
  }
  return null
}

function pickString(
  record: ObjectLike | null,
  keys: readonly string[]
): string | null {
  const value = pickValue(record, keys)
  if (typeof value !== "string") return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

/**
 * A file text as written: {@link pickString} trims, and a change that only
 * adds or removes leading or trailing whitespace (an indent, a tab column)
 * would then preview as no change at all.
 */
function pickText(record: ObjectLike | null, keys: string[]): string | null {
  const value = pickValue(record, keys)
  return typeof value === "string" && value.length > 0 ? value : null
}

function joinStringArray(values: unknown): string | null {
  if (!Array.isArray(values)) return null
  const parts = values.filter(
    (item): item is string => typeof item === "string" && item.trim().length > 0
  )
  return parts.length > 0 ? parts.join(" ") : null
}

function unescapeInlineEscapes(text: string): string {
  return text
    .replace(/\\r\\n/g, "\n")
    .replace(/\\n/g, "\n")
    .replace(/\\t/g, "\t")
}

function looksLikeDiffPayload(input: string): boolean {
  const normalized = unescapeInlineEscapes(input)
  return (
    normalized.includes("*** Begin Patch") ||
    normalized.includes("*** Update File:") ||
    /^diff --git /m.test(normalized) ||
    (/^--- .+/m.test(normalized) && /^\+\+\+ .+/m.test(normalized)) ||
    /^@@ /m.test(normalized)
  )
}

function buildCompactDiffFromTexts(
  path: string,
  oldText: string,
  newText: string,
  contextLines: number = 2,
  startLine: number = 1
): string | null {
  const oldLines = splitNormalizedLines(oldText)
  const newLines = splitNormalizedLines(newText)

  let prefix = 0
  while (
    prefix < oldLines.length &&
    prefix < newLines.length &&
    oldLines[prefix] === newLines[prefix]
  ) {
    prefix += 1
  }

  let suffix = 0
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] ===
      newLines[newLines.length - 1 - suffix]
  ) {
    suffix += 1
  }

  const removed = oldLines.slice(prefix, oldLines.length - suffix)
  const added = newLines.slice(prefix, newLines.length - suffix)
  if (removed.length === 0 && added.length === 0) return null

  const before = oldLines.slice(Math.max(0, prefix - contextLines), prefix)
  const after = oldLines.slice(
    oldLines.length - suffix,
    Math.min(oldLines.length, oldLines.length - suffix + contextLines)
  )

  const oldStart = Math.max(1, startLine + prefix - before.length)
  const oldCount = before.length + removed.length + after.length
  const newCount = before.length + added.length + after.length

  const parts: string[] = [
    `--- ${path}`,
    `+++ ${path}`,
    `@@ -${oldStart},${oldCount} +${oldStart},${newCount} @@`,
  ]
  for (const line of before) parts.push(` ${line}`)
  for (const line of removed) parts.push(`-${line}`)
  for (const line of added) parts.push(`+${line}`)
  for (const line of after) parts.push(` ${line}`)

  return parts.join("\n")
}

function buildDiffPreviewFromChanges(
  changes: PermissionFileChange[],
  maxFiles: number = 8,
  maxLines: number = 1200
): string | null {
  const meaningful = changes.filter((change) => {
    if (
      typeof change.unifiedDiff === "string" &&
      change.unifiedDiff.trim().length > 0
    ) {
      return true
    }
    return change.oldText.length > 0 || change.newText.length > 0
  })
  if (meaningful.length === 0) return null

  const limited = meaningful.slice(0, maxFiles)
  const lines: string[] = []
  let lineCount = 0
  let truncated = false

  const pushLine = (line: string) => {
    if (lineCount >= maxLines) {
      truncated = true
      return
    }
    lines.push(line)
    lineCount += 1
  }

  for (const change of limited) {
    const block =
      typeof change.unifiedDiff === "string" &&
      change.unifiedDiff.trim().length > 0
        ? trimNewlines(change.unifiedDiff)
        : buildCompactDiffFromTexts(
            change.path,
            change.oldText,
            change.newText,
            2,
            change.startLine ?? 1
          )
    if (!block) continue

    for (const line of block.split("\n")) {
      pushLine(line)
      if (truncated) break
    }
    if (truncated) break
    pushLine("")
  }

  if (meaningful.length > limited.length) {
    lines.push(`# ... ${meaningful.length - limited.length} more files omitted`)
  }
  if (truncated) {
    lines.push("# ... diff preview truncated")
  }

  const preview = trimNewlines(lines.join("\n"))
  return preview.trim().length > 0 ? preview : null
}

/** `text` without its leading and trailing line breaks — and nothing else: a
 *  diff line's own trailing whitespace is part of the change. */
function trimNewlines(text: string): string {
  return text.replace(/^[\r\n]+|[\r\n]+$/g, "")
}

/** Past this many fields the generic view gives way to the JSON. */
const MAX_INPUT_FIELDS = 40
/** Nested objects listed field by field down to this depth. */
const MAX_INPUT_FIELD_DEPTH = 2

function collectInputFields(input: ObjectLike | null): PermissionInputField[] {
  if (!input) return []
  const out: PermissionInputField[] = []
  let overflow = false
  const visit = (obj: ObjectLike, prefix: string[], depth: number) => {
    for (const [name, value] of Object.entries(obj)) {
      if (value === undefined) continue
      if (out.length >= MAX_INPUT_FIELDS) {
        overflow = true
        return
      }
      const path = [...prefix, name]
      if (
        value !== null &&
        typeof value === "object" &&
        !Array.isArray(value) &&
        depth < MAX_INPUT_FIELD_DEPTH &&
        Object.keys(value).length > 0
      ) {
        visit(value as ObjectLike, path, depth + 1)
        continue
      }
      const text = typeof value === "string" ? value : stringifyJson(value)
      out.push({
        path,
        value: text,
        multiline: text.includes("\n") || text.length > 80,
      })
    }
  }
  visit(input, [], 0)
  return overflow ? [] : out
}

function stringifyJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value ?? "")
  }
}

/**
 * The command a permission request is asking to run, dug out of whatever shape
 * the agent used.
 *
 * `verbatim` marks a string LEAF sitting directly under a key that names a
 * command (`command`, `cmd`, `script`, `args`, `argv`, `command_args`). Such a
 * string is the command, so two heuristics that otherwise discard it do not
 * apply. Both exist to stop the broad walk over an unknown outer value from
 * mistaking a stringified payload for a command, and on a command leaf they
 * only ever produce false negatives:
 *
 * - The `{` / `[` prefix is an envelope hint, and plenty of ordinary shell
 *   opens with it — `[ -f package.json ] && pnpm test`, `{ npm test; }`, and
 *   on PowerShell every `[System.Environment]::OSVersion`-style expression.
 *   Only a string that FAILS to parse is shell: one that parses is a real
 *   envelope and is unwrapped exactly as before, so an `argv` sent as
 *   `["bash","-lc","ls"]` keeps joining and a parse that finds no command
 *   still yields null.
 * - {@link looksLikeDiffPayload} matches any command that WRITES a patch, e.g.
 *   a `cat <<'EOF' > fix.patch` heredoc.
 *
 * Each of those left `command` null, and a null command means the approval card
 * renders no command block at all — the one thing a command approval must never
 * do, and exactly what claude-agent-acp 0.79.0 (#1070) set out to guarantee
 * from its own side.
 *
 * The mark is granted for ONE hop and never travels. `args` is a command key on
 * some agents and a generic MCP argument bag on others, so descending from it
 * into an object drops straight back to the conservative reading: with
 * `{args: {payload: '{"query":"hello"}'}}` the leaf is reached through
 * `payload`, a wrapper key, and stays null rather than becoming a "command"
 * that is really a tool argument — which would also suppress the card's
 * description block.
 */
function extractCommandFromUnknownValue(
  value: unknown,
  depth: number = 0,
  verbatim: boolean = false
): string | null {
  if (depth > 4 || value === null || value === undefined) return null
  if (typeof value === "string") {
    const trimmed = value.trim()
    if (!trimmed) return null
    if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) {
      return !verbatim && looksLikeDiffPayload(trimmed) ? null : trimmed
    }
    try {
      // A real envelope: read it exactly as before. The unwrapped value is
      // structured data again, so it re-earns the mark through its own keys.
      return extractCommandFromUnknownValue(JSON.parse(trimmed), depth + 1)
    } catch {
      // Not JSON at all. On a command leaf that makes it shell syntax; in the
      // open it stays an unreadable payload.
      return verbatim ? trimmed : null
    }
  }

  if (Array.isArray(value)) {
    const joined = joinStringArray(value)
    return joined && joined.trim().length > 0 ? joined.trim() : null
  }

  if (typeof value !== "object") return null
  const obj = value as ObjectLike

  for (const key of COMMAND_DIRECT_KEYS) {
    const direct = extractCommandFromUnknownValue(obj[key], depth + 1, true)
    if (direct) return direct
  }

  const nestedKeys = [
    "rawInput",
    "raw_input",
    "input",
    "arguments",
    "params",
    "payload",
  ]
  for (const key of nestedKeys) {
    // A wrapper, not a command field. Never carry the caller's mark in here:
    // that is what would let an `args` bag's generic `payload` leaf be read as
    // a command. Unmarked descent is exactly the pre-existing behaviour.
    const nested = extractCommandFromUnknownValue(obj[key], depth + 1)
    if (nested) return nested
  }

  return null
}

function extractDiffPreview(
  rawInput: unknown,
  rawInputObj: ObjectLike | null
): string | null {
  const candidates: unknown[] = [rawInput]
  if (rawInputObj) {
    for (const key of EXPLICIT_DIFF_KEYS) {
      candidates.push(rawInputObj[key])
    }
  }

  for (const candidate of candidates) {
    if (typeof candidate !== "string") continue
    const normalized = unescapeInlineEscapes(candidate).trim()
    if (!normalized) continue
    if (looksLikeDiffPayload(normalized)) return normalized
  }

  return null
}

function parseChangeRecord(
  path: string,
  value: unknown
): PermissionFileChange | null {
  const normalizedPath = path.trim()
  if (!normalizedPath) return null

  if (typeof value === "string") {
    return {
      path: normalizedPath,
      oldText: "",
      newText: value,
      unifiedDiff: undefined,
    }
  }

  const record = asObject(value)
  if (!record) {
    return {
      path: normalizedPath,
      oldText: "",
      newText: "",
    }
  }

  const oldText =
    pickText(record, [
      "old_string",
      "oldString",
      "old_text",
      "oldText",
      "old",
      "before",
    ]) ?? ""
  const newText =
    pickText(record, [
      "new_string",
      "newString",
      "new_text",
      "newText",
      "new",
      "after",
      "content",
      "text",
      "new_source",
      "newSource",
    ]) ?? ""
  const unifiedDiff =
    pickString(record, ["unifiedDiff", "unified_diff", "diff", "patch"]) ??
    undefined

  const rawStartLine = record._start_line ?? record.start_line
  const startLine =
    typeof rawStartLine === "number" && rawStartLine > 0
      ? rawStartLine
      : undefined

  return {
    path: normalizedPath,
    oldText,
    newText,
    unifiedDiff,
    startLine,
  }
}

function extractRawInputFileChanges(rawInputObj: ObjectLike | null): {
  changes: PermissionFileChange[]
  hasDirectFileChange: boolean
} {
  if (!rawInputObj) return { changes: [], hasDirectFileChange: false }

  const changes: PermissionFileChange[] = []
  let hasDirectFileChange = false
  const byChangesObject = asObject(rawInputObj.changes)
  if (byChangesObject) {
    for (const [path, value] of Object.entries(byChangesObject)) {
      const parsed = parseChangeRecord(path, value)
      if (parsed) changes.push(parsed)
    }
  }

  const directPath = pickString(rawInputObj, FILE_PATH_KEYS) ?? null

  if (directPath) {
    const oldText =
      pickText(rawInputObj, [
        "old_string",
        "oldString",
        "old_text",
        "oldText",
      ]) ?? ""
    const newText =
      pickText(rawInputObj, [
        "new_string",
        "newString",
        "new_text",
        "newText",
        "content",
        "text",
        "new_source",
      ]) ?? ""

    if (oldText || newText || changes.length === 0) {
      const rawSl = rawInputObj._start_line ?? rawInputObj.start_line
      hasDirectFileChange = true
      changes.push({
        path: directPath,
        oldText,
        newText,
        unifiedDiff: undefined,
        startLine: typeof rawSl === "number" && rawSl > 0 ? rawSl : undefined,
      })
    }
  }

  return { changes, hasDirectFileChange }
}

/** The line between two hunks of one file (`HUNK_SEPARATOR` in Rust). */
const HUNK_SEPARATOR = "⋯"

function extractContentDiffChanges(
  toolCallObj: ObjectLike | null
): PermissionFileChange[] {
  if (!toolCallObj) return []
  const content = asArray(toolCallObj.content)
  if (!content) return []

  const changes: PermissionFileChange[] = []
  const byPath = new Map<string, PermissionFileChange>()
  const hunksByPath = new Map<string, { oldText: string; newText: string }[]>()
  for (const item of content) {
    const record = asObject(item)
    if (!record) continue
    const type = pickString(record, ["type"])?.toLowerCase()
    if (type !== "diff") continue

    const path = pickString(record, ["path"])
    if (!path) continue
    const oldText = pickText(record, ["old_text", "oldText"]) ?? ""
    const newText = pickText(record, ["new_text", "newText"]) ?? ""
    // Several blocks for one path are hunks of ONE edit (agy 1.5.22 previews
    // a multi-site `edit_file` one block per edit). Keep them together, or the
    // merge keeps only the first: the texts joined as the backend joins live
    // diffs (`HUNK_SEPARATOR`), and the preview one hunk per block, so no hunk
    // is diffed against another.
    const prev = byPath.get(path)
    if (prev) {
      prev.oldText = `${prev.oldText}\n${HUNK_SEPARATOR}\n${oldText}`
      prev.newText = `${prev.newText}\n${HUNK_SEPARATOR}\n${newText}`
      hunksByPath.get(path)?.push({ oldText, newText })
      continue
    }
    const change: PermissionFileChange = {
      path,
      oldText,
      newText,
      unifiedDiff: undefined,
    }
    byPath.set(path, change)
    hunksByPath.set(path, [{ oldText, newText }])
    changes.push(change)
  }
  for (const change of changes) {
    const hunks = hunksByPath.get(change.path) ?? []
    if (hunks.length < 2) continue
    const parts: string[] = []
    for (const hunk of hunks) {
      const diff = buildCompactDiffFromTexts(
        change.path,
        hunk.oldText,
        hunk.newText
      )
      if (!diff) continue
      // Every hunk carries the same `---` / `+++` header; keep the first.
      parts.push(
        parts.length === 0 ? diff : diff.split("\n").slice(2).join("\n")
      )
    }
    if (parts.length > 0) change.unifiedDiff = parts.join("\n")
  }
  return changes
}

/**
 * Pull the agent's human-readable description out of the ACP `content` array.
 *
 * Some agents (e.g. Kimi Code) populate nothing in `rawInput` and instead carry
 * the request description as a `ToolCallContent::Content` item — shaped
 * `{ type: "content", content: { type: "text", text: "..." } }`. Without this,
 * `parsePermissionToolCall` finds no structured fields and the dialog falls back
 * to dumping raw JSON. ACP says clients SHOULD render this text as Markdown.
 *
 * Defensive about shape: also accepts a flattened `{ type: "text", text }` item
 * and a directly-stringified `content`. Diff-like payloads are skipped here —
 * they are handled by `extractContentDiffChanges`.
 */
function extractContentText(toolCallObj: ObjectLike | null): string | null {
  if (!toolCallObj) return null
  const content = asArray(toolCallObj.content)
  if (!content) return null

  const parts: string[] = []
  for (const item of content) {
    const record = asObject(item)
    if (!record) continue
    const type = pickString(record, ["type"])?.toLowerCase()
    // Only consider text-bearing items; skip diff / terminal / image / audio.
    if (type && type !== "content" && type !== "text") continue

    let text: string | null = null
    const inner = asObject(record.content)
    if (inner) {
      const innerType = pickString(inner, ["type"])?.toLowerCase()
      if (!innerType || innerType === "text") {
        text = pickString(inner, ["text"])
      }
    } else if (typeof record.content === "string") {
      const trimmed = record.content.trim()
      text = trimmed.length > 0 ? trimmed : null
    }
    if (!text) text = pickString(record, ["text"])
    if (!text || looksLikeDiffPayload(text)) continue
    parts.push(text)
  }

  if (parts.length === 0) return null
  const joined = parts.join("\n\n").trim()
  return joined.length > 0 ? joined : null
}

function collectLocationPaths(toolCallObj: ObjectLike | null): string[] {
  if (!toolCallObj) return []
  const locations = asArray(toolCallObj.locations)
  if (!locations) return []

  const paths: string[] = []
  for (const item of locations) {
    const record = asObject(item)
    if (!record) continue
    const path = pickString(record, ["path"])
    if (path) paths.push(path)
  }
  return paths
}

function collectDiffPaths(diffText: string | null): string[] {
  if (!diffText) return []
  const paths = new Set<string>()
  for (const line of diffText.split("\n")) {
    if (line.startsWith("*** Add File: ")) {
      paths.add(line.slice(14).trim())
      continue
    }
    if (line.startsWith("*** Update File: ")) {
      paths.add(line.slice(17).trim())
      continue
    }
    if (line.startsWith("*** Delete File: ")) {
      paths.add(line.slice(17).trim())
      continue
    }
    if (line.startsWith("+++ ")) {
      const path = line.slice(4).replace(/^b\//, "").trim()
      if (path && path !== "/dev/null") paths.add(path)
    }
  }
  return Array.from(paths)
}

function mergeFileChanges(
  changes: PermissionFileChange[]
): PermissionFileChange[] {
  const merged = new Map<string, PermissionFileChange>()
  for (const change of changes) {
    const path = change.path.trim()
    if (!path) continue
    const prev = merged.get(path)
    if (!prev) {
      merged.set(path, { ...change, path })
      continue
    }

    const oldText = prev.oldText || change.oldText
    const newText = prev.newText || change.newText
    const unifiedDiff = prev.unifiedDiff || change.unifiedDiff
    const startLine = prev.startLine ?? change.startLine
    merged.set(path, { path, oldText, newText, unifiedDiff, startLine })
  }
  return Array.from(merged.values())
}

function parsePlanEntries(
  rawInputObj: ObjectLike | null
): PermissionPlanEntry[] {
  if (!rawInputObj) return []

  const candidates = PLAN_LIST_KEYS.map((key) => pickValue(rawInputObj, [key]))

  for (const candidate of candidates) {
    const list = asArray(candidate)
    if (!list || list.length === 0) continue
    const entries: PermissionPlanEntry[] = []
    for (const item of list) {
      const record = asObject(item)
      if (!record) continue
      const text =
        pickString(record, [
          "step",
          "content",
          "title",
          "task",
          "description",
        ]) ?? null
      if (!text) continue
      entries.push({
        text,
        status: pickString(record, ["status", "state"]),
      })
    }
    if (entries.length > 0) return entries
  }

  return []
}

function parseAllowedPrompts(
  rawInputObj: ObjectLike | null
): PermissionAllowedPrompt[] {
  if (!rawInputObj) return []
  const list = asArray(pickValue(rawInputObj, ALLOWED_PROMPTS_KEYS))
  if (!list || list.length === 0) return []

  const prompts: PermissionAllowedPrompt[] = []
  for (const item of list) {
    const record = asObject(item)
    if (!record) continue
    const prompt = pickString(record, ["prompt", "description", "text"])
    const tool = pickString(record, ["tool", "toolName", "tool_name"])
    if (prompt) {
      prompts.push({ prompt, tool: tool ?? "" })
    }
  }
  return prompts
}

/**
 * Longest agent-authored label promoted to the card's heading. The heading is a
 * single truncated line on both surfaces, so this is not what keeps it on one
 * line — it keeps a pathological `description` (the field is agent-authored and
 * unbounded on the wire) from riding the broadcast event and the snapshot as a
 * heading. Same reasoning, and the same number, as
 * {@link MAX_PERMISSION_CHANGE_CHARS}.
 */
const MAX_HEADING_CHARS = 200

/**
 * The model's own one-line label for a shell command, read straight off the
 * tool input — the field claude-agent-acp itself used as the approval heading
 * through 0.78.0 (`compactText(input.description)`) before #1070 replaced it
 * with the command.
 *
 * Returns null when the label is missing or merely restates the command, so the
 * caller keeps whatever heading it already had rather than printing the command
 * a third time.
 */
function shellCommandLabel(
  rawInputObj: ObjectLike | null,
  command: string
): string | null {
  for (const key of HEADING_LABEL_KEYS) {
    const label = pickString(rawInputObj, [key])
    if (label && label !== command) {
      return label.slice(0, MAX_HEADING_CHARS)
    }
  }
  return null
}

interface CollectExtraInputFieldsParams {
  rawInputObj: ObjectLike | null
  inputFields: PermissionInputField[]
  displayedHeading: string
  networkHost: string | null
  command: string | null
  cwd: string | null
  combinedChanges: PermissionFileChange[]
  rawInputHasDirectFileChange: boolean
  contentDiffChanges: PermissionFileChange[]
  explicitDiffPreview: string | null
  diffPreview: string | null
  planEntries: PermissionPlanEntry[]
  planExplanation: string | null
  planMarkdown: string | null
  allowedPrompts: PermissionAllowedPrompt[]
  modeTarget: string | null
  url: string | null
  query: string | null
  prompt: string | null
}

function collectExtraInputFields({
  rawInputObj,
  inputFields,
  displayedHeading,
  networkHost,
  command,
  cwd,
  combinedChanges,
  rawInputHasDirectFileChange,
  contentDiffChanges,
  explicitDiffPreview,
  diffPreview,
  planEntries,
  planExplanation,
  planMarkdown,
  allowedPrompts,
  modeTarget,
  url,
  query,
  prompt,
}: CollectExtraInputFieldsParams): PermissionInputField[] {
  if (inputFields.length === 0) return []

  const consumedCommandKey =
    command !== null && rawInputObj
      ? (COMMAND_DIRECT_KEYS.find(
          (key) =>
            key in rawInputObj &&
            extractCommandFromUnknownValue(rawInputObj[key], 1, true) ===
              command
        ) ?? null)
      : null

  const renderedFilePaths = new Set(combinedChanges.map((c) => c.path.trim()))
  const hasChangesObject = asObject(rawInputObj?.changes) !== null
  const headingTrimmed = displayedHeading.trim()
  const hasWeb = url !== null || query !== null

  return inputFields.filter((field) => {
    const topKey = field.path[0]
    const lastKey = field.path[field.path.length - 1]
    const isTopLevel = field.path.length === 1
    const trimmedValue = field.value.trim()

    if (
      isTopLevel &&
      isKeyInList(HEADING_LABEL_KEYS, topKey) &&
      ((headingTrimmed !== "" && trimmedValue === headingTrimmed) ||
        (command !== null && trimmedValue === command))
    ) {
      return false
    }

    if (
      networkHost !== null &&
      isTopLevel &&
      topKey === "host" &&
      trimmedValue === networkHost
    ) {
      return false
    }

    if (command !== null) {
      if (isTopLevel && topKey === consumedCommandKey) return false
      if (
        consumedCommandKey === null &&
        field.path.length > 1 &&
        isKeyInList(COMMAND_DIRECT_KEYS, lastKey) &&
        trimmedValue === command
      ) {
        return false
      }
    }

    if (
      command !== null &&
      cwd !== null &&
      isTopLevel &&
      isKeyInList(CWD_KEYS, topKey) &&
      trimmedValue === cwd
    ) {
      return false
    }

    if (combinedChanges.length > 0) {
      if (
        isTopLevel &&
        isKeyInList(FILE_PATH_KEYS, topKey) &&
        renderedFilePaths.has(trimmedValue)
      ) {
        return false
      }

      if (diffPreview !== null) {
        if (
          explicitDiffPreview !== null &&
          isTopLevel &&
          isKeyInList(EXPLICIT_DIFF_KEYS, topKey) &&
          looksLikeDiffPayload(field.value)
        ) {
          return false
        }
        if (hasChangesObject && topKey === "changes") {
          return false
        }
        if (
          rawInputHasDirectFileChange &&
          isTopLevel &&
          isKeyInList(DIRECT_EDIT_TEXT_KEYS, topKey)
        ) {
          return false
        }
        if (contentDiffChanges.length > 0) {
          if (isTopLevel && (topKey === "Edits" || topKey === "edits")) {
            return false
          }
          if (
            isTopLevel &&
            (topKey === "Content" ||
              topKey === "content" ||
              topKey === "Target" ||
              topKey === "Replacement") &&
            contentDiffChanges.some(
              (c) =>
                c.newText.trim() === trimmedValue ||
                c.oldText.trim() === trimmedValue
            )
          ) {
            return false
          }
          if (isTopLevel && topKey === "_start_line") {
            return false
          }
        }
      }
    }

    if (isTopLevel) {
      if (planEntries.length > 0 && isKeyInList(PLAN_LIST_KEYS, topKey)) {
        return false
      }
      if (planMarkdown !== null && topKey === "plan") return false
      if (planExplanation !== null && topKey === "explanation") return false
      if (
        allowedPrompts.length > 0 &&
        isKeyInList(ALLOWED_PROMPTS_KEYS, topKey)
      ) {
        return false
      }
      if (modeTarget !== null && isKeyInList(MODE_TARGET_KEYS, topKey)) {
        return false
      }
      if (
        url !== null &&
        (topKey === "url" ||
          topKey === "Url" ||
          topKey === "uri" ||
          topKey === "href") &&
        trimmedValue === url
      ) {
        return false
      }
      if (query !== null && topKey === "query" && trimmedValue === query) {
        return false
      }
      if (
        hasWeb &&
        prompt !== null &&
        topKey === "prompt" &&
        trimmedValue === prompt
      ) {
        return false
      }
    }

    return true
  })
}

function formatFallbackTitle(kind: string): string {
  const normalized = kind.replace(/_/g, " ").trim()
  if (!normalized) return "Permission Request"
  return normalized
    .split(/\s+/)
    .map((part) => part[0].toUpperCase() + part.slice(1))
    .join(" ")
}

export function parsePermissionToolCall(
  toolCall: unknown
): ParsedPermissionToolCall {
  const toolCallObj = asObject(toolCall)
  const rawKind =
    pickString(toolCallObj, [
      "kind",
      "tool_name",
      "toolName",
      "name",
      "type",
    ]) ?? "tool"
  // ACP kinds are protocol families; native transcript items already carry
  // their canonical family. Keep stable names in quotes and rule suggestions.
  const acpKinds: Record<string, string> = {
    execute: "bash",
    search: "grep",
    fetch: "webfetch",
    think: "task",
    other: "tool",
  }
  const normalizedKind = Object.prototype.hasOwnProperty.call(acpKinds, rawKind)
    ? acpKinds[rawKind]
    : normalizeToolName(rawKind)

  const rawInputValue =
    pickValue(toolCallObj, [
      "rawInput",
      "raw_input",
      "input",
      "arguments",
      "params",
      "payload",
    ]) ?? null
  const rawInputObj = asObject(rawInputValue)

  const found =
    extractCommandFromUnknownValue(rawInputValue) ??
    extractCommandFromUnknownValue(toolCallObj)
  // Only a command sent as one string carries its quoting; one joined from an
  // argv has lost it, and lifting that would misread the script.
  const command =
    found !== null &&
    typeof rawInputObj?.command === "string" &&
    rawInputObj.command.trim() === found
      ? liftShellWrapper(found)
      : found

  const cwd =
    pickString(rawInputObj, CWD_KEYS) ?? pickString(toolCallObj, CWD_KEYS)

  const explicitDiffPreview = extractDiffPreview(rawInputValue, rawInputObj)
  const {
    changes: rawInputFileChanges,
    hasDirectFileChange: rawInputHasDirectFileChange,
  } = extractRawInputFileChanges(rawInputObj)
  const contentDiffChanges = extractContentDiffChanges(toolCallObj)
  const locationPaths = collectLocationPaths(toolCallObj)
  const diffPaths = collectDiffPaths(explicitDiffPreview)

  const combinedChanges = mergeFileChanges([
    ...rawInputFileChanges,
    ...contentDiffChanges,
    ...locationPaths.map((path) => ({
      path,
      oldText: "",
      newText: "",
      unifiedDiff: undefined,
    })),
    ...diffPaths.map((path) => ({
      path,
      oldText: "",
      newText: "",
      unifiedDiff: undefined,
    })),
  ])
  const diffPreview =
    explicitDiffPreview ?? buildDiffPreviewFromChanges(combinedChanges)

  let additions = 0
  let deletions = 0
  if (diffPreview) {
    const stats = countUnifiedDiffLineChanges(diffPreview)
    additions = stats.additions
    deletions = stats.deletions
  } else {
    for (const change of combinedChanges) {
      if (
        typeof change.unifiedDiff === "string" &&
        change.unifiedDiff.trim().length > 0
      ) {
        const stats = countUnifiedDiffLineChanges(change.unifiedDiff)
        additions += stats.additions
        deletions += stats.deletions
        continue
      }
      const stats = estimateChangedLineStats(change.oldText, change.newText)
      additions += stats.additions
      deletions += stats.deletions
    }
  }

  const planEntries = parsePlanEntries(rawInputObj)
  const planExplanation = pickString(rawInputObj, ["explanation"])

  const rawPlan = rawInputObj ? pickValue(rawInputObj, ["plan"]) : null
  const planMarkdown =
    typeof rawPlan === "string" && rawPlan.trim().length > 0 ? rawPlan : null

  const allowedPrompts = parseAllowedPrompts(rawInputObj)

  const modeTarget = pickString(rawInputObj, MODE_TARGET_KEYS) ?? null

  const url =
    pickString(rawInputObj, ["Url", "url", "uri", "href"]) ??
    pickString(toolCallObj, ["Url", "url", "uri", "href"])
  const query =
    pickString(rawInputObj, ["query"]) ?? pickString(toolCallObj, ["query"])
  const prompt =
    pickString(rawInputObj, ["prompt"]) ?? pickString(toolCallObj, ["prompt"])

  const contentText = extractContentText(toolCallObj)

  const title =
    pickString(toolCallObj, ["title", "tool_name", "toolName", "name"]) ??
    formatFallbackTitle(normalizedKind)

  // NOTE the underscore key: the permission request forwards the raw ACP
  // ToolCallUpdate serialization (serde renames `meta` → `_meta`), unlike tool
  // parts whose event field is plain `meta`.
  const metaObj = asObject(pickValue(toolCallObj, ["_meta"]))

  // `_meta.claudeCode.title` (claude-agent-acp ≥0.63), else `_meta.permission
  // .title` — the backend hoists the latter off the REQUEST for codex-acp
  // ≥1.7.0, whose four fixed titles ("Run command?", "Make edits?", …) read
  // better as a heading than the generic `toolCall.title` beside them
  // ("Run command", "Edit files").
  const metaHeading =
    pickString(asObject(pickValue(metaObj, ["claudeCode"])), ["title"]) ??
    pickString(asObject(pickValue(metaObj, ["permission"])), ["title"]) ??
    null

  // …unless that heading IS the command the card already renders in its own
  // block, in which case it is not a heading at all. claude-agent-acp 0.79.0
  // (#1070) made a `Bash`/`PowerShell` approval's `_meta.permission.title` the
  // raw command — byte-identical to `toolCall.title` — so that a client with no
  // command view cannot approve a command it was never shown. codeg has that
  // view, so taking the string as its heading would print the command twice and
  // push the model's own one-line label off the card entirely: the adapter
  // still ships it (as `toolCall.content`, since codeg advertises no
  // `terminal_output` capability), but the dialog surfaces `contentText` only
  // when NO structured view exists, and a command card always has one.
  //
  // Keyed on the SHAPE, not on an adapter version — the pinned version only
  // governs what codeg INSTALLS, while `resolve_npx_command` launches whatever
  // is on PATH, so "this is claude_code" never implies "this is ≥0.79.0". An
  // equal-to-the-command heading reads the same on every agent and every
  // version, including 0.78.0, whose `shellTitle` fell back to the bare tool
  // name once a description passed its 160-char compaction limit.
  const description =
    metaHeading !== null &&
    command !== null &&
    (metaHeading === command || metaHeading === found)
      ? (shellCommandLabel(rawInputObj, command) ?? metaHeading)
      : metaHeading === null && command !== null && title === command
        ? shellCommandLabel(rawInputObj, command)
        : metaHeading

  // Why the agent needs this approval, in its own words. codex-acp ≥1.7.0 puts
  // Codex's `reason` here; before 1.7.0 the same sentence WAS `toolCall.title`,
  // so leaving it unread would quietly drop the most decision-relevant line on
  // the card. Only `version: 1` is honoured — a reshaped revision is better
  // shown as nothing than half-understood.
  const reason = parsePermissionMetaDescription(
    pickValue(metaObj, ["permission"])
  )

  // Same block, same `version: 1` gate as `reason` above. Strictly `true`: the
  // extension documents the field as the literal `true` when present, and a
  // truthy-coerced string or number would be a reshaped block this build does
  // not understand.
  const defaultToNo = parsePermissionMetaFlag(
    pickValue(metaObj, ["permission"]),
    "defaultToNo"
  )

  const networkHost =
    pickString(asObject(pickValue(metaObj, ["claudeCode"])), ["toolName"]) ===
    SANDBOX_NETWORK_TOOL
      ? pickString(rawInputObj, ["host"])
      : null

  const autoReview = parseAntigravityAutoReview(metaObj)
  const highRiskGuard = parseHighRiskGuard(metaObj)
  const inputFields = collectInputFields(rawInputObj)
  const displayedHeading = networkHost ? "" : (description ?? title)
  const extraInputFields = collectExtraInputFields({
    rawInputObj,
    inputFields,
    displayedHeading,
    networkHost,
    command,
    cwd,
    combinedChanges,
    rawInputHasDirectFileChange,
    contentDiffChanges,
    explicitDiffPreview,
    diffPreview,
    planEntries,
    planExplanation,
    planMarkdown,
    allowedPrompts,
    modeTarget,
    url,
    query,
    prompt,
  })

  return {
    title,
    description,
    reason,
    defaultToNo,
    networkHost,
    normalizedKind,
    command,
    cwd,
    fileChanges: combinedChanges,
    additions,
    deletions,
    diffPreview,
    planEntries,
    planExplanation,
    planMarkdown,
    allowedPrompts,
    modeTarget,
    url,
    query,
    prompt,
    contentText,
    inputFields,
    extraInputFields,
    inputNote: pickString(metaObj, ["prompt"]),
    autoReview,
    highRiskGuard,
    jsonPreview: stringifyJson(toolCallObj ?? toolCall),
  }
}

/**
 * Maximum permission-change descriptions rendered for one option, and the
 * per-description character cap. The wire list is agent-authored and rides the
 * broadcast event + snapshot, so a bound keeps a pathological (or simply very
 * broad) grant from turning the permission card into a wall of text. Anything
 * past the cap is dropped rather than summarized — the option's own name still
 * states what it does.
 */
const MAX_PERMISSION_CHANGES = 6
const MAX_PERMISSION_CHANGE_CHARS = 200

/**
 * How long a permission change lasts, and where it is written — normalized from
 * the wire's `lifetime: {scope, storage?}` pair into one flat token the card can
 * label directly.
 *
 * `persistent` is the deliberate catch-all for a `scope: "persistent"` whose
 * `storage` we do not recognize: the destination is unknown but the fact that it
 * OUTLIVES the session is the part the user must not miss, so it degrades to a
 * weaker warning rather than to silence.
 */
export type PermissionChangeScope =
  | "session"
  | "process"
  | "user"
  | "project"
  | "project_local"
  | "persistent"

export interface PermissionOptionChange {
  /** The agent's own rendered sentence for this change. */
  description: string
  /**
   * `null` when the change carries no lifetime, reports `scope: "unknown"`, or
   * uses a scope this build does not know — the card then says nothing about
   * duration rather than guessing at one.
   */
  scope: PermissionChangeScope | null
}

/** Wire `lifetime` → {@link PermissionChangeScope}; see the type's doc. */
function parseChangeScope(lifetime: unknown): PermissionChangeScope | null {
  const record = asObject(lifetime)
  const scope = pickString(record, ["scope"])
  if (scope === "session") return "session"
  if (scope === "process") return "process"
  if (scope !== "persistent") return null
  switch (pickString(record, ["storage"])) {
    case "user":
      return "user"
    case "project":
      return "project"
    case "project_local":
      return "project_local"
    default:
      return "persistent"
  }
}

/**
 * The plain `description` of a version-1 `_meta.permission` block, trimmed to the
 * card's budget. Shared by the request level and the flat option form; the
 * `changes[]` form is parsed by {@link parsePermissionOptionChanges} instead.
 *
 * Only `version: 1` is honoured — a future revision may reshape the block, and
 * showing it half-understood is worse than showing nothing.
 */
function parsePermissionMetaDescription(permission: unknown): string | null {
  const record = asObject(permission)
  if (!record || record.version !== 1) return null
  const description = pickString(record, ["description"])
  return description ? description.slice(0, MAX_PERMISSION_CHANGE_CHARS) : null
}

/**
 * Read a boolean flag out of the same request-level `_meta.permission` block
 * {@link parsePermissionMetaDescription} reads, under the same `version: 1`
 * gate.
 *
 * Only a real `true` counts. These flags gate a SAFER presentation, so the
 * failure direction matters: an unrecognised shape has to fall back to the
 * ordinary card, never to a card that claims a hint it did not understand.
 */
function parsePermissionMetaFlag(permission: unknown, key: string): boolean {
  const record = asObject(permission)
  if (!record || record.version !== 1) return false
  return record[key] === true
}

/**
 * What picking a permission option would change: the agent's own sentence for
 * each change, plus how long it lasts.
 *
 * Two shapes, both under `_meta.permission` on a `PermissionOption`:
 *
 * - `{version: 1, changes: [...]}` — claude-agent-acp 0.64.1–0.72.0 (#930) and
 *   codex-acp 1.1.8–1.6.2 (#342). Every change carries a rendered English
 *   sentence ("Allow access to api.example.com for this session", "Allow all
 *   Bash calls").
 * - `{version: 1, description}` — codex-acp ≥1.7.0, which dropped `changes[]`
 *   entirely. It sends this only on MCP elicitation approvals ("Run the tool and
 *   remember this choice for this session."); command and file-change options
 *   now spell the grant out in the option NAME instead, which the button already
 *   renders. Read as a single scope-less change so those cards keep their
 *   per-option explanation.
 *
 * BOTH producers are now historical: claude-agent-acp 0.73.0 rebuilt its
 * permission layer the way codex 1.7.0 did and its options carry NO `_meta` at
 * all, so on the pinned versions this returns `[]` every time. It is kept
 * because the adapter version is user-selectable (`supports_custom_version()`
 * is true for every npx agent), so a pin anywhere in the ranges above still
 * feeds it.
 *
 * `lifetime` is read (in the `changes[]` form) because `description` alone does
 * NOT always answer "for how long": codex wrote the duration into its sentences,
 * claude (through 0.72.0) did not — it reported `{scope: "session"}` vs
 * `{scope: "persistent", storage: "project"}` structurally instead. Left unread,
 * claude's most common card would pair an "Always Allow" button with "Allow all
 * Bash calls" and never reveal that the grant expires with the session (or,
 * worse, that it is about to be written into settings the repo commits). 0.73.0
 * closes that gap on its own by naming the grant AND its duration in the button
 * ("Yes, and always allow access to <paths> from this project", "Yes, during
 * this session"), which is why losing the scope chip there is acceptable rather
 * than a regression to repair. The remaining structural fields (`targets`,
 * `ruleBehavior`) stay ignored: those `description` really does summarize.
 * codex's flat form carries no lifetime at all, hence `scope: null`.
 */
export function parsePermissionOptionChanges(
  meta: Record<string, unknown> | null | undefined
): PermissionOptionChange[] {
  const permission = asObject(pickValue(asObject(meta), ["permission"]))
  if (!permission || permission.version !== 1) return []
  const changes = permission.changes
  if (!Array.isArray(changes)) {
    const description = parsePermissionMetaDescription(permission)
    return description ? [{ description, scope: null }] : []
  }
  const out: PermissionOptionChange[] = []
  for (const change of changes) {
    if (out.length >= MAX_PERMISSION_CHANGES) break
    const record = asObject(change)
    const description = pickString(record, ["description"])
    if (!description) continue
    out.push({
      description: description.slice(0, MAX_PERMISSION_CHANGE_CHARS),
      scope: parseChangeScope(pickValue(record, ["lifetime"])),
    })
  }
  return out
}

function parseAntigravityAutoReview(
  metaObj: ObjectLike | null
): AntigravityAutoReviewInfo | null {
  const antigravity = asObject(pickValue(metaObj, ["antigravity"]))
  const autoReview = asObject(pickValue(antigravity, ["autoReview"]))
  if (!autoReview) return null

  const cap = (value: string | null) =>
    value ? value.slice(0, MAX_PERMISSION_CHANGE_CHARS) : null
  const decision = cap(pickString(autoReview, ["decision"]))
  const mode = cap(pickString(autoReview, ["mode"]))
  const trigger = cap(
    pickString(autoReview, ["trigger", "reason", "explanation"])
  )
  if (!decision && !mode && !trigger) return null
  return { decision, mode, trigger }
}

function parseHighRiskGuard(
  metaObj: ObjectLike | null
): HighRiskGuardInfo | null {
  const codeg = asObject(pickValue(metaObj, ["codeg"]))
  const guard = asObject(pickValue(codeg, ["highRiskGuard"]))
  if (!guard) return null
  const reason = pickString(guard, ["reason", "message"])
  const code = pickString(guard, ["code"])
  if (!reason && !code) return null
  return {
    code: code ?? null,
    reason: (reason ?? code ?? "").slice(0, MAX_PERMISSION_CHANGE_CHARS),
  }
}

const SUBCOMMAND_CLIS = new Set([
  "git",
  "cargo",
  "pnpm",
  "npm",
  "yarn",
  "gh",
  "docker",
  "kubectl",
  "go",
  "rustup",
  "pip",
  "uv",
])

/**
 * Sub-commands that run arbitrary code or programs (`uv run <script>`,
 * `docker run <image>`): a `command(<cli> <sub>)` prefix would allow anything,
 * so only the exact command is suggested for them.
 */
const BROAD_SUBCOMMANDS = new Set([
  "uv run",
  "uv tool",
  "npm exec",
  "npm x",
  "pnpm exec",
  "pnpm dlx",
  "yarn dlx",
  "yarn exec",
  "docker run",
  "docker exec",
  "kubectl exec",
  "kubectl run",
  "go run",
  "cargo run",
  "gh extension",
])

function sanitizeRuleArg(value: string): string | null {
  const singleLine = value.trim()
  if (
    !singleLine ||
    singleLine.includes("\n") ||
    singleLine.includes("\r") ||
    singleLine.includes(")")
  ) {
    return null
  }
  return singleLine
}

function commandBaseName(token: string): string {
  const normalized = token.replace(/\\/g, "/")
  const base = normalized.split("/").pop() ?? normalized
  return base.replace(/\.(exe|cmd|bat)$/i, "")
}

/**
 * Shells, interpreters and launchers. `command(<one of these>)` would allow
 * any script or nested command they are given, so it is never suggested.
 */
const BROAD_EXECUTABLES = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "ksh",
  "fish",
  "pwsh",
  "powershell",
  "cmd",
  "wsl",
  "env",
  "sudo",
  "xargs",
  "python",
  "python3",
  "py",
  "node",
  "deno",
  "bun",
  "ruby",
  "perl",
  "php",
  "npx",
  "pnpx",
  "bunx",
  "uvx",
  "ash",
  "mksh",
  "eval",
  "exec",
  "iex",
  "invoke-expression",
  "invoke-command",
  "start-process",
  "command",
  "nohup",
  "setsid",
  "timeout",
  "watch",
  "doas",
  "su",
  "runas",
  "pythonw",
  "tsx",
  "ts-node",
  "agy",
  "codex",
  "claude",
  "gemini",
])

/**
 * The executable as a rule must name it. Codeg's allow matching compares the
 * executable word itself: a bare `git` only matches a bare `git`, and
 * `C:\Tools\git.exe` only matches that path. So a path-qualified executable
 * keeps its path (forward slashes, quoted when it contains spaces).
 */
function ruleExecutable(token: string): string | null {
  if (!/[\\/]/.test(token)) {
    return /["'`$()]/.test(token) ? null : commandBaseName(token)
  }
  const slashed = token.replace(/\\/g, "/")
  if (/["'`$()]/.test(slashed)) return null
  return /\s/.test(slashed) ? `"${slashed}"` : slashed
}

/** PowerShell treats U+2018–U+201E as quotes; POSIX shells do not. */
function hasTypographicQuote(command: string): boolean {
  return /[\u2018-\u201e]/.test(command)
}

function extractMcpRuleTarget(
  toolCallObj: ObjectLike | null,
  rawInputObj: ObjectLike | null,
  normalizedKind: string
): string | null {
  const serverName = pickString(rawInputObj, [
    "ServerName",
    "serverName",
    "server_name",
  ])
  const toolName = pickString(rawInputObj, [
    "ToolName",
    "toolName",
    "tool_name",
  ])
  if (serverName && toolName) {
    const safeServer = sanitizeRuleArg(serverName)
    const safeTool = sanitizeRuleArg(toolName)
    return safeServer && safeTool ? `${safeServer}/${safeTool}` : null
  }

  const isMcpCandidateKind =
    normalizedKind === "other" ||
    normalizedKind === "tool" ||
    normalizedKind === "mcp" ||
    normalizedKind === "execute"

  if (!isMcpCandidateKind) return null

  const metaObj = asObject(pickValue(toolCallObj, ["_meta"]))
  const candidates = [
    pickString(asObject(pickValue(metaObj, ["claudeCode"])), ["toolName"]),
    pickString(asObject(pickValue(metaObj, ["permission"])), ["title"]),
    pickString(toolCallObj, ["title", "tool_name", "toolName", "name"]),
  ].filter((c): c is string => Boolean(c))

  for (const rawCandidate of candidates) {
    const stripped = rawCandidate.replace(/^run\s+/i, "").trim()
    const claudeMatch = stripped.match(
      /^mcp__([a-zA-Z0-9._-]+)__([a-zA-Z0-9._-]+)$/
    )
    if (claudeMatch) {
      return `${claudeMatch[1]}/${claudeMatch[2]}`
    }
    const agyMatch = stripped.match(
      /^mcp_([a-zA-Z0-9._-]+?)_([a-zA-Z0-9][a-zA-Z0-9._-]*)$/
    )
    if (agyMatch) {
      return `${agyMatch[1]}/${agyMatch[2]}`
    }
    if (normalizedKind !== "execute") {
      const colonMatch = stripped.match(
        /^([a-zA-Z0-9._-]+):\s*([a-zA-Z0-9._-]+)$/
      )
      if (colonMatch) {
        return `${colonMatch[1]}/${colonMatch[2]}`
      }
      const hyphenServerMatch = stripped.match(
        /^([a-zA-Z0-9._-]+-[a-zA-Z0-9._-]+)_([a-zA-Z0-9._-]+)$/
      )
      if (hyphenServerMatch) {
        return `${hyphenServerMatch[1]}/${hyphenServerMatch[2]}`
      }
    }
  }
  return null
}

function tokenizeShellWords(command: string): {
  tokens: string[]
  quoted: boolean[]
  /** Offset in `command` just past each token, including a closing quote. */
  ends: number[]
} {
  const tokens: string[] = []
  const quoted: boolean[] = []
  const ends: number[] = []
  let i = 0
  while (i < command.length) {
    while (i < command.length && /\s/.test(command[i])) i += 1
    if (i >= command.length) break
    const quote = command[i] === '"' || command[i] === "'" ? command[i] : null
    let token = ""
    if (quote) {
      i += 1
      while (i < command.length) {
        if (quote === '"' && command[i] === "\\" && command[i + 1] === '"') {
          token += '"'
          i += 2
          continue
        }
        if (quote === "'" && command[i] === "'" && command[i + 1] === "'") {
          token += "'"
          i += 2
          continue
        }
        if (command[i] === quote) {
          i += 1
          break
        }
        token += command[i]
        i += 1
      }
    } else {
      while (i < command.length && !/\s/.test(command[i])) {
        token += command[i]
        i += 1
      }
    }
    if (token) {
      tokens.push(token)
      quoted.push(quote !== null)
      ends.push(i)
    }
  }
  return { tokens, quoted, ends }
}

function isShellVarStart(ch: string): boolean {
  if (!ch) return false
  return /^[A-Za-z0-9_{(@*#?\-$!]$/.test(ch)
}

function hasShellMetacharsMode(
  command: string,
  posixEscapes: boolean
): boolean {
  let inSingle = false
  let inAnsiSingle = false
  let inDouble = false
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]
    if (inAnsiSingle) {
      if (ch === "\\") {
        if (i + 1 >= command.length) return true
        i += 1
        continue
      }
      if (ch === "'") inAnsiSingle = false
      continue
    }
    if (inSingle) {
      if (ch === "'") {
        // PowerShell escapes literal single quotes inside '...' as ''.
        if (!posixEscapes && command[i + 1] === "'") {
          i += 1
          continue
        }
        inSingle = false
      }
      continue
    }
    if (inDouble) {
      if (posixEscapes && ch === "\\") {
        if (i + 1 >= command.length) return true
        i += 1
        continue
      }
      if (ch === '"') {
        inDouble = false
      } else if (
        ch === "`" ||
        (ch === "$" && isShellVarStart(command[i + 1] ?? ""))
      ) {
        return true
      }
      continue
    }
    if (posixEscapes && ch === "\\") {
      const next = command[i + 1]
      if (!next || next === "\n" || next === "\r") return true
      i += 1
      continue
    }
    if (posixEscapes && ch === "$" && command[i + 1] === "'") {
      return true
    }
    if (ch === "'") {
      inSingle = true
    } else if (ch === '"') {
      inDouble = true
    } else if (
      ch === ";" ||
      ch === "|" ||
      ch === "&" ||
      ch === ">" ||
      ch === "<" ||
      ch === "`" ||
      ch === "(" ||
      ch === ")" ||
      ch === "{" ||
      ch === "}" ||
      ch === "*" ||
      ch === "?" ||
      ch === "[" ||
      ch === "]" ||
      ch === "\n" ||
      ch === "\r"
    ) {
      return true
    } else if (ch === "$" && isShellVarStart(command[i + 1] ?? "")) {
      return true
    }
  }
  // An unclosed quote is unsafe: shells disagree on where it ends.
  return inSingle || inAnsiSingle || inDouble
}

function hasUnquotedShellMetachars(command: string): boolean {
  return (
    hasShellMetacharsMode(command, true) ||
    hasShellMetacharsMode(command, false)
  )
}

function unwrapSingleShellWrapper(command: string): string | null {
  const trimmed = command.trim()
  if (!trimmed) return null
  const { tokens, quoted } = tokenizeShellWords(trimmed)
  if (tokens.length < 3) return null
  const exe = commandBaseName(tokens[0]).toLowerCase()
  let payloadIdx = -1

  if (exe === "pwsh" || exe === "powershell") {
    let idx = 1
    while (idx < tokens.length) {
      const flag = tokens[idx].toLowerCase()
      if (flag === "-command" || flag === "-c") {
        payloadIdx = idx + 1
        break
      }
      if (
        flag === "-executionpolicy" ||
        flag === "-ep" ||
        flag === "-inputformat" ||
        flag === "-if" ||
        flag === "-outputformat" ||
        flag === "-of" ||
        flag === "-windowstyle" ||
        flag === "-w" ||
        flag === "-version" ||
        flag === "-v" ||
        flag === "-custompipename" ||
        flag === "-workingdirectory" ||
        flag === "-wd" ||
        flag === "-settingsfile" ||
        flag === "-configurationname" ||
        flag === "-configurationfile"
      ) {
        idx += 2
        continue
      }
      if (flag.startsWith("-")) {
        idx += 1
        continue
      }
      return null
    }
  } else if (exe === "cmd") {
    let idx = 1
    while (idx < tokens.length) {
      const flag = tokens[idx].toLowerCase()
      if (flag === "/c" || flag === "/k") {
        payloadIdx = idx + 1
        break
      }
      if (flag.startsWith("/")) {
        idx += 1
        continue
      }
      return null
    }
  } else if (exe === "sh" || exe === "bash" || exe === "zsh") {
    let idx = 1
    while (idx < tokens.length) {
      const flag = tokens[idx]
      if (flag === "-c" || flag === "-lc") {
        payloadIdx = idx + 1
        break
      }
      if (flag.startsWith("-")) {
        idx += 1
        continue
      }
      return null
    }
  }

  if (payloadIdx < 0 || payloadIdx >= tokens.length) return null
  if (quoted[payloadIdx]) {
    if (payloadIdx + 1 !== tokens.length) return null
    return tokens[payloadIdx].trim() || null
  }
  return tokens.slice(payloadIdx).join(" ").trim() || null
}

function unwrapCommandForSuggestion(command: string): string {
  let current = command.trim()
  for (let i = 0; i < 2; i += 1) {
    const inner = unwrapSingleShellWrapper(current)
    if (!inner) break
    current = inner
  }
  return current
}

function pushUniqueSuggestion(
  out: AntigravityRuleSuggestion[],
  seen: Set<string>,
  rule: string,
  labelKind: AntigravityRuleLabelKind
) {
  if (!rule || seen.has(rule)) return
  seen.add(rule)
  out.push({ rule, labelKind })
}

/**
 * Suggest ordered multi-granularity Antigravity permission rules for a tool
 * call (recommended rule first), safely unwrapping single-command shell
 * wrappers and refusing chained commands.
 */
export function suggestAntigravityPermissionRules(
  toolCall: unknown,
  parsed?: ParsedPermissionToolCall
): AntigravityRuleSuggestion[] {
  const resolved = parsed ?? parsePermissionToolCall(toolCall)
  const toolCallObj = asObject(toolCall)
  const rawInputValue =
    pickValue(toolCallObj, [
      "rawInput",
      "raw_input",
      "input",
      "arguments",
      "params",
      "payload",
    ]) ?? null
  const rawInputObj = asObject(rawInputValue)
  const out: AntigravityRuleSuggestion[] = []
  const seen = new Set<string>()

  if (!resolved.command) {
    const mcpTarget = extractMcpRuleTarget(
      toolCallObj,
      rawInputObj,
      resolved.normalizedKind
    )
    if (mcpTarget) {
      pushUniqueSuggestion(out, seen, `mcp(${mcpTarget})`, "mcp_tool")
      const slash = mcpTarget.indexOf("/")
      if (slash > 0) {
        pushUniqueSuggestion(
          out,
          seen,
          `mcp(${mcpTarget.slice(0, slash)}/*)`,
          "mcp_server"
        )
      }
      return out
    }
  }

  if (resolved.command) {
    const rawTrimmed = resolved.command.trim()
    // Codeg never auto-allows a command with typographic quotes, so a rule
    // suggested for one would never apply.
    if (
      !rawTrimmed ||
      hasUnquotedShellMetachars(rawTrimmed) ||
      hasTypographicQuote(rawTrimmed)
    ) {
      return out
    }
    const effective = unwrapCommandForSuggestion(rawTrimmed)
    if (
      !effective ||
      effective.includes("\n") ||
      effective.includes("\r") ||
      hasUnquotedShellMetachars(effective)
    ) {
      return out
    }
    const { tokens, quoted, ends } = tokenizeShellWords(effective)
    const first = tokens[0] ? ruleExecutable(tokens[0]) : null
    if (first && !/[;|&><$`'()]/.test(first) && sanitizeRuleArg(first)) {
      const baseName = commandBaseName(tokens[0]).toLowerCase()
      const second = tokens[1]
      const secondQuoted = quoted[1] ?? false
      // Most specific first: the dialog pre-fills the first suggestion.
      if (
        SUBCOMMAND_CLIS.has(baseName) &&
        second &&
        !BROAD_SUBCOMMANDS.has(`${baseName} ${second.toLowerCase()}`) &&
        !secondQuoted &&
        !second.startsWith("-") &&
        /^[a-zA-Z0-9][a-zA-Z0-9._:-]*$/.test(second)
      ) {
        pushUniqueSuggestion(
          out,
          seen,
          `command(${first} ${second})`,
          "subcommand"
        )
      }
      // `ends[0]` skips the raw first word, including any quotes around it.
      const rest = effective.slice(ends[0]).trim()
      const safeExact = rest ? sanitizeRuleArg(`${first} ${rest}`) : null
      if (safeExact) {
        pushUniqueSuggestion(out, seen, `command(${safeExact})`, "exact")
      }
      // The whole executable with any arguments: broadest, so last, and never
      // for a shell or interpreter.
      // A CLI with a code-running sub-command (`uv run`, `docker run`) is as
      // broad as an interpreter when allowed whole.
      const runsArbitraryCode =
        BROAD_EXECUTABLES.has(baseName) ||
        [...BROAD_SUBCOMMANDS].some((sub) => sub.startsWith(`${baseName} `))
      if (!runsArbitraryCode) {
        pushUniqueSuggestion(out, seen, `command(${first})`, "command")
      }
      return out
    }
  }

  const filePath =
    resolved.fileChanges[0]?.path ??
    collectLocationPaths(toolCallObj)[0] ??
    pickString(rawInputObj, FILE_PATH_KEYS)
  if (filePath) {
    const safePath = sanitizeRuleArg(filePath.replace(/\\/g, "/"))
    if (safePath) {
      const rawToolKind =
        pickString(toolCallObj, ["kind"])?.trim().toLowerCase() ?? ""
      const action =
        resolved.normalizedKind === "read" || rawToolKind === "search"
          ? "read_file"
          : resolved.normalizedKind === "edit" ||
              resolved.normalizedKind === "write" ||
              resolved.normalizedKind === "delete" ||
              resolved.normalizedKind === "move"
            ? "write_file"
            : null
      if (action) {
        pushUniqueSuggestion(out, seen, `${action}(${safePath})`, "file")
        const lastSlash = safePath.lastIndexOf("/")
        if (lastSlash > 0) {
          const parent = safePath.slice(0, lastSlash + 1)
          const isWindowsDriveRoot = /^[a-zA-Z]:\/$/.test(parent)
          if (!isWindowsDriveRoot && parent !== "/") {
            pushUniqueSuggestion(out, seen, `${action}(${parent})`, "directory")
          }
        }
        return out
      }
    }
  }

  if (resolved.url) {
    const safeUrl = sanitizeRuleArg(resolved.url)
    if (safeUrl) {
      pushUniqueSuggestion(out, seen, `read_url(${safeUrl})`, "url")
      try {
        const host = sanitizeRuleArg(new URL(resolved.url).hostname)
        if (host) {
          pushUniqueSuggestion(out, seen, `read_url(${host})`, "url_host")
        }
      } catch {
        // Ignore unparseable URL when suggesting host rule.
      }
      return out
    }
  }

  return out
}

/**
 * Suggest a generalized Antigravity permission rule (`command(...)`, `mcp(...)`,
 * `read_file(...)`, `write_file(...)`, `read_url(...)`) from a permission request's
 * tool call so the user can review and persist it in one click.
 */
export function suggestAntigravityPermissionRule(
  toolCall: unknown,
  parsed?: ParsedPermissionToolCall
): string | null {
  return suggestAntigravityPermissionRules(toolCall, parsed)[0]?.rule ?? null
}

const MAX_REJECTION_SUMMARY_TOTAL_CHARS = 320
const MAX_REJECTION_COMMAND_CHARS = 240
const MAX_REJECTION_CWD_CHARS = 120
const MAX_REJECTION_FIELD_CHARS = 240

function collapseWhitespaceSingleLine(text: string): string {
  return text.replace(/\s+/g, " ").trim()
}

function truncateWithEllipsis(text: string, maxChars: number): string {
  if (maxChars <= 0) return ""
  const chars = Array.from(text)
  if (chars.length <= maxChars) return text
  if (maxChars === 1) return "…"
  return `${chars.slice(0, maxChars - 1).join("")}…`
}

/**
 * Produce 1–3 compact, single-line summary strings describing a permission
 * request for quoting inside a "reject with note" message. Avoids raw diffs
 * and raw JSON dumps, capping the combined length at 320 chars.
 */
export function summarizePermissionRequestForQuote(
  parsed: ParsedPermissionToolCall
): string[] {
  const headingRaw = parsed.networkHost
    ? "Network access"
    : (parsed.description ?? parsed.title)
  const heading = collapseWhitespaceSingleLine(headingRaw)
  const kind = collapseWhitespaceSingleLine(parsed.normalizedKind)
  const line1 =
    kind &&
    kind !== "other" &&
    heading &&
    !heading.toLowerCase().includes(kind.toLowerCase())
      ? `${heading} (${kind})`
      : heading || kind || "tool"

  const lines: string[] = [line1]

  if (parsed.command) {
    const cmd = truncateWithEllipsis(
      collapseWhitespaceSingleLine(parsed.command),
      MAX_REJECTION_COMMAND_CHARS
    )
    if (cmd && cmd.toLowerCase() !== heading.toLowerCase()) lines.push(cmd)
    if (parsed.cwd) {
      const cwd = truncateWithEllipsis(
        collapseWhitespaceSingleLine(parsed.cwd),
        MAX_REJECTION_CWD_CHARS
      )
      if (cwd) lines.push(`cwd: ${cwd}`)
    }
  } else if (parsed.fileChanges.length > 0) {
    const shown = parsed.fileChanges
      .slice(0, 3)
      .map((change) => collapseWhitespaceSingleLine(change.path))
      .filter(Boolean)
    if (shown.length > 0) {
      const extra = parsed.fileChanges.length - 3
      const suffix = extra > 0 ? ` (+${extra} more)` : ""
      lines.push(`${shown.join(", ")}${suffix}`)
    }
  } else if (parsed.networkHost) {
    lines.push(`host: ${collapseWhitespaceSingleLine(parsed.networkHost)}`)
  } else if (parsed.url || parsed.query) {
    if (parsed.url) {
      lines.push(
        `url: ${truncateWithEllipsis(collapseWhitespaceSingleLine(parsed.url), MAX_REJECTION_FIELD_CHARS)}`
      )
    }
    if (parsed.query) {
      lines.push(
        `query: ${truncateWithEllipsis(collapseWhitespaceSingleLine(parsed.query), MAX_REJECTION_FIELD_CHARS)}`
      )
    }
  } else if (parsed.modeTarget) {
    lines.push(`mode: ${collapseWhitespaceSingleLine(parsed.modeTarget)}`)
  } else if (parsed.inputFields.length > 0) {
    const entries: string[] = []
    for (const field of parsed.inputFields.slice(0, 3)) {
      const key = field.path.join(".")
      const val = collapseWhitespaceSingleLine(field.value)
      if (!key && !val) continue
      entries.push(`${key}=${val}`)
    }
    if (entries.length > 0) {
      lines.push(
        truncateWithEllipsis(entries.join(", "), MAX_REJECTION_FIELD_CHARS)
      )
    }
  }

  const bounded: string[] = []
  let remaining = MAX_REJECTION_SUMMARY_TOTAL_CHARS
  for (const rawLine of lines) {
    const cleaned = collapseWhitespaceSingleLine(rawLine)
    if (!cleaned || remaining <= 0) continue
    const sepCost = bounded.length > 0 ? 1 : 0
    if (remaining <= sepCost) break
    const room = remaining - sepCost
    const clipped = truncateWithEllipsis(cleaned, room)
    bounded.push(clipped)
    remaining -= sepCost + Array.from(clipped).length
    if (bounded.length >= 3) break
  }
  return bounded
}

/**
 * Format the follow-up message sent to the agent when the user clicks
 * "Reject with note". When `includeRequestContext` is enabled (the default),
 * prefixes the note with a Markdown blockquote built via `buildQuotedMarkdown`
 * so Codeg's existing transcript renderer displays it natively.
 */
export function buildPermissionRejectionMessage(
  parsed: ParsedPermissionToolCall,
  note: string,
  options?: { includeRequestContext?: boolean; headerLabel?: string }
): string {
  const trimmedNote = note.trim()
  if (!trimmedNote) return ""
  if (options?.includeRequestContext === false) return trimmedNote

  const summary = summarizePermissionRequestForQuote(parsed)
  if (summary.length === 0) return trimmedNote

  const header = options?.headerLabel?.trim()
  const quoteLines = header
    ? [`[${header}] ${summary[0]}`, ...summary.slice(1)]
    : summary
  const quoted = buildQuotedMarkdown(quoteLines.join("\n"))
  return quoted ? `${quoted}\n\n${trimmedNote}` : trimmedNote
}
