"use client"

/**
 * The NEW-CONVERSATION DEFAULT (non-mode config option selections such as
 * model / effort) per agentType, plus the last explicitly selected agent, in
 * localStorage (codeg#1179). Written by explicit picks in both drafts and
 * existing conversations (the surfaces decide at pick time; automatic
 * fallbacks never write); read by new drafts, and once by a legacy
 * conversation that never recorded a selection of its own. Every existing
 * conversation keeps its own selection on its row (`conversation.selector_state`,
 * written by the backend), which the backend replays on connect instead of
 * this default — so picking in one conversation never changes another's
 * stored selection, while updating the default for the next new conversation.
 *
 * Session mode is intentionally NOT persisted here: every brand-new session
 * starts from the backend's default auto mode unless explicitly overridden
 * (for example via a one-off connect selection, assistant preset, delegation
 * agent default, or per-call argument).
 *
 * Structure hash is stored alongside values — when the saved value no
 * longer exists in the current option set (item renamed / removed) the
 * backend's `set_session_config_option` will reject the application and
 * the stale value is naturally dropped on the next user pick.
 *
 * Preferences are shipped to the backend at `acp_connect` time (see
 * `getSavedPrefsForConnect`) which applies them to the agent BEFORE
 * the initial `session_modes` / `session_config_options` events are
 * emitted. Snapshots, replays, and live events therefore all carry the
 * user-preferred values uniformly — there is no client-side "intercept
 * incoming event and overwrite locally" path.
 */

import {
  ALL_AGENT_TYPES,
  customAgentId,
  type AgentType,
  type SessionConfigOptionInfo,
  type SessionModeStateInfo,
} from "@/lib/types"

const STORAGE_KEY = "codeg:selector-prefs"
const LAST_AGENT_STORAGE_KEY = "codeg:last-selected-agent"
const MODE_CONFIG_OPTION_ID = "mode"

const VALID_BUILTIN_AGENT_TYPES = new Set<string>(ALL_AGENT_TYPES)
const RETIRED_AGENT_REPLACEMENTS = new Map<string, AgentType>([
  ["custom:kiro-cli", "kiro"],
])

function isValidAgentType(value: string): value is AgentType {
  if (VALID_BUILTIN_AGENT_TYPES.has(value)) return true
  const custom = customAgentId(value as AgentType)
  return custom !== null && custom.trim().length > 0
}

let selectorPrefsVersion = 0
const selectorPrefsListeners = new Set<() => void>()

function notifySelectorPrefsListeners() {
  selectorPrefsVersion += 1
  for (const listener of selectorPrefsListeners) {
    listener()
  }
}

export function subscribeSelectorPrefs(listener: () => void): () => void {
  selectorPrefsListeners.add(listener)
  return () => {
    selectorPrefsListeners.delete(listener)
  }
}

export function getSelectorPrefsVersion(): number {
  return selectorPrefsVersion
}

export function getSavedLastAgent(): AgentType | null {
  if (typeof window === "undefined") return null
  try {
    const raw = localStorage.getItem(LAST_AGENT_STORAGE_KEY)
    if (!raw) return null
    const migrated = RETIRED_AGENT_REPLACEMENTS.get(raw) ?? raw
    return isValidAgentType(migrated) ? migrated : null
  } catch {
    return null
  }
}

export function saveLastSelectedAgent(agentType: AgentType): void {
  if (typeof window === "undefined") return
  if (!isValidAgentType(agentType)) return
  try {
    localStorage.setItem(LAST_AGENT_STORAGE_KEY, agentType)
  } catch {
    /* ignore */
  }
}

export function clearLastSelectedAgent(): void {
  if (typeof window === "undefined") return
  try {
    localStorage.removeItem(LAST_AGENT_STORAGE_KEY)
  } catch {
    /* ignore */
  }
}

function optionOffersValue(
  option: SessionConfigOptionInfo,
  value: string
): boolean {
  if (option.kind.type === "boolean") {
    return value === "true" || value === "false"
  }
  return (
    option.kind.options.some((o) => o.value === value) ||
    option.kind.groups.some((g) => g.options.some((o) => o.value === value))
  )
}

/**
 * Overlay saved/pending config values onto a cached option list without
 * mutating or cloning when nothing changes. Values no longer offered by an
 * option are skipped.
 */
export function applyConfigValuesToOptions(
  options: SessionConfigOptionInfo[],
  values: Record<string, string> | null | undefined
): SessionConfigOptionInfo[] {
  if (!values || options.length === 0) return options
  let next: SessionConfigOptionInfo[] | null = null
  for (let i = 0; i < options.length; i++) {
    const option = options[i]
    const value = values[option.id]
    if (value == null || !optionOffersValue(option, value)) continue
    const current =
      option.kind.type === "boolean"
        ? String(option.kind.current_value)
        : option.kind.current_value
    if (value === current) continue
    next ??= [...options]
    next[i] =
      option.kind.type === "boolean"
        ? {
            ...option,
            kind: { ...option.kind, current_value: value === "true" },
          }
        : {
            ...option,
            kind: { ...option.kind, current_value: value },
          }
  }
  return next ?? options
}

interface SelectorPrefs {
  modeId?: string
  configValues?: Record<string, string>
}

type AllPrefs = Record<string, SelectorPrefs>

function readAll(): AllPrefs {
  if (typeof window === "undefined") return {}
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    return raw ? (JSON.parse(raw) as AllPrefs) : {}
  } catch {
    return {}
  }
}

function writeAll(all: AllPrefs) {
  if (typeof window === "undefined") return
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(all))
    notifySelectorPrefsListeners()
  } catch {
    /* ignore */
  }
}

/**
 * Built-in agent types that took over a custom agent, mapped to the custom
 * agent's id. The database migration that retired it
 * (`m20261015_000001_kiro_builtin_agent`) cannot reach this device-local
 * store, so until the built-in has picks of its own it starts from the custom
 * agent's: both ran the same `kiro-cli acp`, so its saved agent (the mode) is
 * one the built-in offers too.
 */
const RETIRED_CUSTOM_AGENTS = new Map([["kiro", "custom:kiro-cli"]])

function prefsOf(all: AllPrefs, agentType: string): SelectorPrefs | undefined {
  const own = all[agentType]
  if (own) return own
  const retired = RETIRED_CUSTOM_AGENTS.get(agentType)
  return retired ? all[retired] : undefined
}

function stripPersistedModeConfig(
  values: Record<string, string> | undefined
): Record<string, string> | undefined {
  if (!values) return undefined
  const entries = Object.entries(values).filter(
    ([id]) => id !== MODE_CONFIG_OPTION_ID
  )
  return entries.length > 0 ? Object.fromEntries(entries) : undefined
}

function updatePrefs(
  agentType: string,
  fn: (prefs: SelectorPrefs) => SelectorPrefs
) {
  const all = readAll()
  const existing = prefsOf(all, agentType)
  // Re-project onto the current schema so legacy fields (`modesHash`,
  // `configHash`, sticky `modeId`, or persisted `configValues.mode`) don't
  // survive across writes.
  const normalized: SelectorPrefs = {
    configValues: stripPersistedModeConfig(existing?.configValues),
  }
  all[agentType] = fn(normalized)
  writeAll(all)
}

/**
 * cursor-agent's model-parameter vocabulary, as it appeared inside the
 * stringified variants its old picker used.
 *
 * The match below keys on these NAMES, not merely on a `key=value` shape,
 * because healing runs for every agent (see [`healLegacyValues`]) and some
 * agents accept arbitrary model ids: OpenCode builds its selector values as
 * `<provider>/<modelId>` straight from the user's own config, so
 * `mygw/llama[quant=q4]` is a perfectly legitimate id that a shape-only match
 * would truncate on every reconnect.
 */
const CURSOR_VARIANT_KEYS = new Set(["thinking", "context", "effort", "fast"])

/**
 * Heal a `model` preference saved before codeg opted into cursor-agent's
 * parameterized model picker.
 *
 * That older surface identified a model by a stringified variant —
 * `claude-opus-5[thinking=true,context=300k,effort=high,fast=false]` — and the
 * agent now rejects anything but the bare base id, so the saved value would
 * fail to apply on every connect (logged and skipped, i.e. the user silently
 * keeps landing on whatever model Cursor felt like). The base is the prefix
 * before the bracket, which is exactly what the new surface wants; the
 * parameters inside it are re-offered as their own selectors.
 *
 * Matched on the VALUE rather than on the agent id. Scoping this to
 * `agentType === "cursor"` would strand every CUSTOM agent that wraps the same
 * `cursor-agent … acp` binary: the capability gate that turns the new picker on
 * keys on the resolved launch recipe, not on the built-in identity, so those
 * agents get the new surface and carry the very same stale preference under a
 * user-chosen id this module cannot enumerate. Running for everyone is only
 * safe because the match demands cursor's own parameter names — see
 * [`CURSOR_VARIANT_KEYS`].
 */
function healLegacyValues(
  values: Record<string, string>
): Record<string, string> {
  const model = values.model
  if (typeof model !== "string" || !model.endsWith("]")) return values
  // `<= 0` also rejects a leading bracket, which would heal to an empty model.
  const open = model.lastIndexOf("[")
  if (open <= 0) return values
  // Every cursor id is a flat slug — `composer-2.5`, `claude-opus-5-thinking-
  // max-fast`. A namespaced id belongs to somebody else (OpenCode's values are
  // `<provider>/<modelId>`, and the model half comes from the user's own
  // config, so it may legitimately end in anything at all).
  if (model.slice(0, open).includes("/")) return values
  const isVariantSuffix = model
    .slice(open + 1, -1)
    .split(",")
    .every((param) => {
      const eq = param.indexOf("=")
      return eq > 0 && CURSOR_VARIANT_KEYS.has(param.slice(0, eq))
    })
  if (!isVariantSuffix) return values
  return { ...values, model: model.slice(0, open) }
}

// ── Read ──

/**
 * Always returns `null`: new sessions do not inherit a sticky mode preference
 * from localStorage (they start from the backend's default auto mode).
 */
// eslint-disable-next-line @typescript-eslint/no-unused-vars
export function getSavedModeId(_agentType: string): string | null {
  return null
}

/**
 * Read all saved non-mode preferences for an agent. Returned shape mirrors
 * what the backend `acp_connect` command accepts (`preferred_mode_id` +
 * `preferred_config_values`). Persisted `modeId` and `configValues.mode` are
 * intentionally ignored so new sessions always start from the backend's
 * default auto mode, while a one-off {@link setConnectSelection} still keeps
 * its explicit `mode` override for that single surface.
 */
export function getSavedPrefsForConnect(
  agentType: string,
  /** The surface connecting: a one-off selection registered for it
   *  ({@link setConnectSelection}) is laid over the saved default. */
  contextKey?: string
): {
  modeId: string | null
  configValues: Record<string, string> | null
} {
  const prefs = prefsOf(readAll(), agentType)
  const rawSaved = stripPersistedModeConfig(prefs?.configValues)
  const saved =
    rawSaved && Object.keys(rawSaved).length > 0
      ? healLegacyValues(rawSaved)
      : null
  const own = contextKey != null ? connectSelections.get(contextKey) : null
  const configValues =
    own && own.agentType === agentType
      ? { ...saved, ...own.configValues }
      : saved
  return {
    modeId: null,
    configValues,
  }
}

// ── One-off connect selections (memory only) ──

/**
 * Config selections a surface's FIRST connect starts from instead of the saved
 * default, keyed by its connection key — never persisted, and never written to
 * the default. The selection bubble's ask composer picks the new
 * conversation's model and options before any connection exists; registering
 * them here lets `acp_connect` apply them on the session it creates, the same
 * atomic way it applies the default (no "default first, then switch" flicker,
 * no set racing the first send).
 *
 * Laid over the default rather than replacing it: an option the pick leaves
 * out still starts from the saved value. Ignored for any other agent than the
 * one it was picked for, and harmless after the conversation exists — the
 * backend replays the row's own stored selection over it from then on.
 */
const connectSelections = new Map<
  string,
  { agentType: string; configValues: Record<string, string> }
>()

export function setConnectSelection(
  contextKey: string,
  agentType: string,
  configValues: Record<string, string>
) {
  if (Object.keys(configValues).length === 0) {
    connectSelections.delete(contextKey)
    return
  }
  connectSelections.set(contextKey, { agentType, configValues })
}

export function clearConnectSelection(contextKey: string) {
  connectSelections.delete(contextKey)
}

/** Whether the surface's first connect starts from a one-off selection. */
export function hasConnectSelection(contextKey: string): boolean {
  return connectSelections.has(contextKey)
}

// ── Save (user actions only) ──

/** No-op: session mode picks apply only to the current session/draft. */
export function saveModePreference(
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  _agentType: string,
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  _modes: SessionModeStateInfo
) {
  /* intentionally not persisted */
}

export function saveConfigPreference(
  agentType: string,
  configId: string,
  valueId: string
) {
  if (configId === MODE_CONFIG_OPTION_ID) return
  updatePrefs(agentType, (prefs) => ({
    ...prefs,
    configValues: { ...prefs.configValues, [configId]: valueId },
  }))
}
