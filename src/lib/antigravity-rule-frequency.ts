const STORAGE_KEY = "codeg.antigravity.ruleApprovalFrequency.v1"
const MAX_WORKSPACES = 20
const MAX_RULES_PER_WORKSPACE = 50
const DEFAULT_WORKSPACE_KEY = "__global__"

export const PROACTIVE_RECOMMEND_THRESHOLD = 2

interface RuleFrequencyEntry {
  count: number
  lastSeen: number
  dismissed: boolean
  promoted: boolean
}

interface WorkspaceFrequencyBucket {
  lastSeen: number
  rules: Record<string, RuleFrequencyEntry>
}

interface FrequencyStoreData {
  version: 1
  workspaces: Record<string, WorkspaceFrequencyBucket>
}

function normalizeWorkspaceKey(workspace: string | null | undefined): string {
  const trimmed = (workspace ?? "").trim()
  if (!trimmed) return DEFAULT_WORKSPACE_KEY
  const windowsStyle =
    /^[a-zA-Z]:[\\/]/.test(trimmed) || trimmed.startsWith("\\\\")
  let normalized = windowsStyle ? trimmed.replace(/\\/g, "/") : trimmed
  while (normalized.length > 1 && normalized.endsWith("/")) {
    if (/^[a-zA-Z]:\/$/.test(normalized)) break
    normalized = normalized.slice(0, -1)
  }
  return windowsStyle ? normalized.toLowerCase() : normalized
}

function normalizeRuleKey(rule: string): string {
  return rule.trim()
}

function emptyStore(): FrequencyStoreData {
  return { version: 1, workspaces: {} }
}

function readStore(): FrequencyStoreData {
  if (typeof window === "undefined") return emptyStore()
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY)
    if (!raw) return emptyStore()
    const parsed = JSON.parse(raw) as Partial<FrequencyStoreData> | null
    if (
      !parsed ||
      parsed.version !== 1 ||
      typeof parsed.workspaces !== "object" ||
      parsed.workspaces === null
    ) {
      return emptyStore()
    }
    return {
      version: 1,
      workspaces: parsed.workspaces,
    }
  } catch {
    return emptyStore()
  }
}

function pruneStore(store: FrequencyStoreData): FrequencyStoreData {
  const wsEntries = Object.entries(store.workspaces)
    .filter(
      ([, bucket]) =>
        bucket &&
        typeof bucket === "object" &&
        typeof bucket.rules === "object" &&
        bucket.rules !== null
    )
    .sort((a, b) => (b[1].lastSeen ?? 0) - (a[1].lastSeen ?? 0))
    .slice(0, MAX_WORKSPACES)

  const workspaces: Record<string, WorkspaceFrequencyBucket> = {}
  for (const [wsKey, bucket] of wsEntries) {
    const ruleEntries = Object.entries(bucket.rules)
      .filter(([, entry]) => entry && typeof entry.count === "number")
      .sort((a, b) => (b[1].lastSeen ?? 0) - (a[1].lastSeen ?? 0))
      .slice(0, MAX_RULES_PER_WORKSPACE)
    const rules: Record<string, RuleFrequencyEntry> = {}
    for (const [ruleKey, entry] of ruleEntries) {
      rules[ruleKey] = {
        count: Math.max(0, Math.floor(entry.count)),
        lastSeen: typeof entry.lastSeen === "number" ? entry.lastSeen : 0,
        dismissed: Boolean(entry.dismissed),
        promoted: Boolean(entry.promoted),
      }
    }
    workspaces[wsKey] = {
      lastSeen: typeof bucket.lastSeen === "number" ? bucket.lastSeen : 0,
      rules,
    }
  }
  return { version: 1, workspaces }
}

function writeStore(store: FrequencyStoreData): void {
  if (typeof window === "undefined") return
  try {
    const pruned = pruneStore(store)
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(pruned))
  } catch {
    // Ignore storage quota or privacy-mode errors.
  }
}

function getEntry(
  store: FrequencyStoreData,
  workspace: string | null | undefined,
  rule: string
): RuleFrequencyEntry | null {
  const wsKey = normalizeWorkspaceKey(workspace)
  const ruleKey = normalizeRuleKey(rule)
  if (!ruleKey) return null
  return store.workspaces[wsKey]?.rules[ruleKey] ?? null
}

export function getAntigravityRuleApprovalCount(
  workspace: string | null | undefined,
  rule: string
): number {
  return getEntry(readStore(), workspace, rule)?.count ?? 0
}

export function shouldProactivelySuggestRule(
  workspace: string | null | undefined,
  rule: string
): boolean {
  const entry = getEntry(readStore(), workspace, rule)
  if (!entry) return false
  if (entry.dismissed || entry.promoted) return false
  return entry.count >= PROACTIVE_RECOMMEND_THRESHOLD
}

export function recordManualAntigravityApproval(
  workspace: string | null | undefined,
  rule: string
): number {
  const ruleKey = normalizeRuleKey(rule)
  if (!ruleKey) return 0
  const wsKey = normalizeWorkspaceKey(workspace)
  const now = Date.now()
  const store = readStore()
  const bucket = store.workspaces[wsKey] ?? { lastSeen: now, rules: {} }
  const prev = bucket.rules[ruleKey] ?? {
    count: 0,
    lastSeen: now,
    dismissed: false,
    promoted: false,
  }
  const nextCount = prev.count + 1
  bucket.lastSeen = now
  bucket.rules[ruleKey] = {
    ...prev,
    count: nextCount,
    lastSeen: now,
  }
  store.workspaces[wsKey] = bucket
  writeStore(store)
  return nextCount
}

export function markAntigravityRulePromoted(
  workspace: string | null | undefined,
  rule: string
): void {
  const ruleKey = normalizeRuleKey(rule)
  if (!ruleKey) return
  const wsKey = normalizeWorkspaceKey(workspace)
  const now = Date.now()
  const store = readStore()
  const bucket = store.workspaces[wsKey] ?? { lastSeen: now, rules: {} }
  const prev = bucket.rules[ruleKey] ?? {
    count: 0,
    lastSeen: now,
    dismissed: false,
    promoted: false,
  }
  bucket.lastSeen = now
  bucket.rules[ruleKey] = {
    ...prev,
    lastSeen: now,
    promoted: true,
  }
  store.workspaces[wsKey] = bucket
  writeStore(store)
}

export function dismissAntigravityRulePromotion(
  workspace: string | null | undefined,
  rule: string
): void {
  const ruleKey = normalizeRuleKey(rule)
  if (!ruleKey) return
  const wsKey = normalizeWorkspaceKey(workspace)
  const now = Date.now()
  const store = readStore()
  const bucket = store.workspaces[wsKey] ?? { lastSeen: now, rules: {} }
  const prev = bucket.rules[ruleKey] ?? {
    count: 0,
    lastSeen: now,
    dismissed: false,
    promoted: false,
  }
  bucket.lastSeen = now
  bucket.rules[ruleKey] = {
    ...prev,
    lastSeen: now,
    dismissed: true,
  }
  store.workspaces[wsKey] = bucket
  writeStore(store)
}

export function resetAntigravityRuleFrequencyForTests(): void {
  if (typeof window === "undefined") return
  try {
    window.localStorage.removeItem(STORAGE_KEY)
  } catch {
    // Ignore errors in test cleanup.
  }
}
