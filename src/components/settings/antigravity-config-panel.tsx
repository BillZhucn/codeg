"use client"

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import { useTranslations } from "next-intl"
import {
  Check,
  Copy,
  Eye,
  EyeOff,
  Loader2,
  Plus,
  Save,
  ShieldAlert,
  ShieldCheck,
  ExternalLink,
  Trash2,
} from "lucide-react"
import { toast } from "sonner"

import {
  AgentPanelCard,
  AgentPanelGroup,
  AgentPanelSaveBar,
} from "@/components/settings/agent-panel-layout"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { BrowserLink } from "@/components/ui/browser-link"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import {
  acpAntigravityGetPolicy,
  acpAntigravityLoginCancel,
  acpAntigravityLoginFinish,
  acpAntigravityLoginStart,
  acpAntigravitySignOut,
  acpAntigravityUpdatePolicy,
  acpListAgents,
  acpUpdateAgentConfig,
  listFolders,
  type AntigravityLoginOutcome,
  type AntigravityLoginStart,
  type ProviderBindingArgs,
} from "@/lib/api"
import { toErrorMessage } from "@/lib/app-error"
import { cn, copyTextToClipboard } from "@/lib/utils"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Switch } from "@/components/ui/switch"
import {
  AntigravityModelLevelsEditor,
  antigravityRowFor,
  antigravityRowsList,
  antigravityRowsReplaceList,
  parseAntigravityBindingModel,
  serializeAntigravityBindingModel,
  type AntigravityModelLevels,
} from "@/components/settings/antigravity-model-levels"
import { useProviderModels } from "@/hooks/use-provider-models"
import {
  effectiveProtocol,
  endpointUrl,
  modelsProtocolOf,
  sharedProtocols,
} from "@/lib/provider-binding"
import type {
  AcpAgentInfo,
  AntigravityCodegPolicy,
  AntigravityCodegPolicyPatch,
  AntigravitySettings,
  AntigravityStructuredConfig,
  AntigravityWorkspacePolicy,
  FolderInfo,
  ModelProviderInfo,
  ProviderProtocol,
} from "@/lib/types"

/**
 * codeg 侧记录所选认证方式的开关。`agy acp` 不会读取它，启动路径用它决定：
 * 1) 哪些凭据环境变量允许透传给子进程（`apply_antigravity_env_policy`）；
 * 2) 是否在握手阶段发送非交互式 `authenticate`（`gemini-api-key` / `agent-platform`）。
 */
const AGY_AUTH_METHOD_ENV = "AGY_AUTH_METHOD"
/** The Gemini Developer API key, read when `auth.type = gemini-api-key`. */
const GEMINI_API_KEY_ENV = "GEMINI_API_KEY"
/** Agent Platform's own key. Mutually exclusive with the project/location
 * pair: when it is set the server suppresses both (its `_vertex_config` logs
 * "project and location suppressed by the key"). */
const GOOGLE_API_KEY_ENV = "GOOGLE_API_KEY"
const GOOGLE_CLOUD_PROJECT_ENV = "GOOGLE_CLOUD_PROJECT"
const GOOGLE_CLOUD_LOCATION_ENV = "GOOGLE_CLOUD_LOCATION"
/** codeg 侧权限模式启动旋钮："1" 启动 `agy acp --dangerously-skip-permissions`
 * （Turbo 模式，自动批准所有工具权限请求），"0" 或未设置则保持默认，由会话 mode
 * 与权限规则决定。`agy` 本身不读取该环境变量，由后端启动路径转换为 CLI 参数。 */
const AGY_DANGEROUSLY_SKIP_PERMISSIONS_ENV = "AGY_DANGEROUSLY_SKIP_PERMISSIONS"
/** codeg-side knob: "1" launches `agy acp --sandbox` (terminal commands run
 * under the CLI's sandbox restrictions). Read by `antigravity_knob_args`. */
const AGY_SANDBOX_ENV = "AGY_SANDBOX"
/** codeg-side knob: "1" launches `agy acp --disable-telemetry`. */
const AGY_DISABLE_TELEMETRY_ENV = "AGY_DISABLE_TELEMETRY"
/** The model gateway `agy acp` sends every model call to once it is set —
 * the model list and each turn, with `AGY_LLM_GATEWAY_API_KEY` as a Bearer
 * token, in the format the launch names from the binding
 * (`AGY_LLM_GATEWAY_WIRE_PROTOCOL`). Written for a bound model provider; the
 * launch then keeps every Google credential away from the CLI
 * (`antigravity_gateway_bound`). */
const AGY_LLM_GATEWAY_URL_ENV = "AGY_LLM_GATEWAY_URL"
const AGY_LLM_GATEWAY_API_KEY_ENV = "AGY_LLM_GATEWAY_API_KEY"
/** The CLI's default model. The raw editor's, carried on a binding as its
 * model so a bind does not clear it. */
const AGY_ACP_DEFAULT_MODEL_ENV = "AGY_ACP_DEFAULT_MODEL"

function antigravityFormValuesEqual(
  a: AntigravityFormValues,
  b: AntigravityFormValues
): boolean {
  return (
    a.method === b.method &&
    a.permissionMode === b.permissionMode &&
    a.sandbox === b.sandbox &&
    a.disableTelemetry === b.disableTelemetry &&
    a.geminiApiKey === b.geminiApiKey &&
    a.googleApiKey === b.googleApiKey &&
    a.gcpProject === b.gcpProject &&
    a.gcpLocation === b.gcpLocation
  )
}

/** The level rows a panel opens with: the binding's, else the provider's
 *  stored models with the levels Antigravity's catalog knows for them. */
interface LevelRows {
  /** The provider the rows are for; `undefined` asks for them afresh. */
  providerId: number | null | undefined
  rows: AntigravityModelLevels[]
  /** A list the user has (or once had) — stored, then even emptied — rather
   *  than the provider's models filled in for them. */
  owned: boolean
}

/** The rows for `provider`: the stored ones when it is the bound provider,
 *  else its models with the levels Antigravity's catalog knows. Another
 *  provider's rows would replace this one's model list with models it may
 *  not serve. */
function levelRowsFor(
  agent: Pick<AcpAgentInfo, "model_provider_id" | "model_provider_model">,
  provider: ModelProviderInfo | null
): LevelRows {
  const stored =
    provider && provider.id === agent.model_provider_id
      ? parseAntigravityBindingModel(agent.model_provider_model).models
      : undefined
  return {
    providerId: provider?.id ?? null,
    rows:
      stored ??
      (provider?.models ?? []).map((model) => antigravityRowFor(model.id)),
    owned: stored !== undefined,
  }
}

/** Every key this panel owns, so the settings page can fold the whole set into
 * the raw env draft (see `persistEnv`'s `draftEnvPatch`). */
export const ANTIGRAVITY_ENV_KEYS = [
  AGY_AUTH_METHOD_ENV,
  GEMINI_API_KEY_ENV,
  GOOGLE_API_KEY_ENV,
  GOOGLE_CLOUD_PROJECT_ENV,
  GOOGLE_CLOUD_LOCATION_ENV,
  AGY_DANGEROUSLY_SKIP_PERMISSIONS_ENV,
  AGY_SANDBOX_ENV,
  AGY_DISABLE_TELEMETRY_ENV,
] as const

/** The gateway keys, which this panel owns only on a save that binds or
 * unbinds a provider: with nothing bound they are the raw editor's, so the
 * settings page folds them into its draft only then. */
export const ANTIGRAVITY_GATEWAY_ENV_KEYS = [
  AGY_LLM_GATEWAY_URL_ENV,
  AGY_LLM_GATEWAY_API_KEY_ENV,
] as const

/**
 * The three auth method ids `agy acp` advertises at `initialize`, in its order.
 * The pre-rebrand `vertex-ai` spelling is still accepted by the CLI but never
 * written by codeg — a second name for one method would render as two buttons.
 */
export type AntigravityAuthMethod =
  | "oauth-personal"
  | "gemini-api-key"
  | "agent-platform"

const AUTH_METHODS: AntigravityAuthMethod[] = [
  "oauth-personal",
  "gemini-api-key",
  "agent-platform",
]

function isAuthMethod(value: string): value is AntigravityAuthMethod {
  return (AUTH_METHODS as string[]).includes(value)
}

/** The persisted method, defaulting to the browser login — the one path that
 * needs no credential of its own, and the one most users are on. A row saved
 * as Gemini Enterprise (`oauth-business`) lands there too: agy 1.5.29 made
 * Enterprise a business plan picked after that one Google sign-in (the CLI and
 * the launch read a stored `oauth-business` as `oauth-personal`), and the next
 * save writes it so, dropping the project and location it kept. */
export function inferAntigravityMethod(
  env: Record<string, string>
): AntigravityAuthMethod {
  const explicit = (env[AGY_AUTH_METHOD_ENV] ?? "").trim()
  return isAuthMethod(explicit) ? explicit : "oauth-personal"
}

export type AntigravityPermissionMode = "default" | "turbo"

/** 读取下次启动将使用的权限模式（与后端 `antigravity_skip_permissions_enabled` 对齐）：
 * 仅显式 `"1"` / `"true"` 启用 Turbo 模式，其余回退为默认询问模式。 */
export function antigravityPermissionModeFromEnv(
  env: Record<string, string>
): AntigravityPermissionMode {
  const value = (env[AGY_DANGEROUSLY_SKIP_PERMISSIONS_ENV] ?? "")
    .trim()
    .toLowerCase()
  return value === "1" || value === "true" ? "turbo" : "default"
}

/** Same reading as the backend's `antigravity_knob_args`: only an explicit
 * `"1"` / `"true"` turns a launch switch on. */
function knobOn(env: Record<string, string>, key: string): boolean {
  const value = (env[key] ?? "").trim().toLowerCase()
  return value === "1" || value === "true"
}

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
}

function arraysEqual(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((item, idx) => item === b[idx])
}

export function antigravitySettingsFromAgent(
  agent: Pick<AcpAgentInfo, "antigravity_settings" | "config_json">
): AntigravitySettings {
  if (agent.antigravity_settings) {
    return {
      permissions_allow: [...agent.antigravity_settings.permissions_allow],
      permissions_ask: [...agent.antigravity_settings.permissions_ask],
      permissions_deny: [...agent.antigravity_settings.permissions_deny],
      tool_permission: agent.antigravity_settings.tool_permission,
      allow_non_workspace_access:
        agent.antigravity_settings.allow_non_workspace_access,
    }
  }
  const raw = (agent.config_json ?? "").replace(/^\uFEFF/, "").trim()
  if (!raw) {
    return {
      permissions_allow: [],
      permissions_ask: [],
      permissions_deny: [],
      tool_permission: null,
      allow_non_workspace_access: null,
    }
  }
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>
    const permissions =
      parsed.permissions &&
      typeof parsed.permissions === "object" &&
      !Array.isArray(parsed.permissions)
        ? (parsed.permissions as Record<string, unknown>)
        : {}
    return {
      permissions_allow: stringArray(permissions.allow),
      permissions_ask: stringArray(permissions.ask),
      permissions_deny: stringArray(permissions.deny),
      tool_permission:
        typeof parsed.toolPermission === "string" &&
        parsed.toolPermission.trim().length > 0
          ? parsed.toolPermission.trim()
          : null,
      allow_non_workspace_access:
        typeof parsed.allowNonWorkspaceAccess === "boolean"
          ? parsed.allowNonWorkspaceAccess
          : null,
    }
  } catch {
    return {
      permissions_allow: [],
      permissions_ask: [],
      permissions_deny: [],
      tool_permission: null,
      allow_non_workspace_access: null,
    }
  }
}

export function appendUniqueRules(
  existing: readonly string[],
  additions: readonly string[]
): string[] {
  const out = existing.map((r) => r.trim()).filter((r) => r.length > 0)
  const seen = new Set(out)
  for (const rule of additions) {
    const trimmed = rule.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out
}

const PRESET_SAFE_DEV_RULES = [
  "command(git status)",
  "command(git diff)",
  "command(git log)",
  "command(pnpm test)",
  "command(cargo check)",
  "command(cargo test)",
] as const

const AGY_TOOL_PERMISSION_UNSET = "__cli_default__"

function isWindowsStylePath(trimmed: string): boolean {
  if (
    trimmed.startsWith("\\\\") ||
    (trimmed.startsWith("//") && !trimmed.startsWith("///"))
  ) {
    return true
  }
  return /^[A-Za-z]:/.test(trimmed)
}

export function normalizeWorkspaceCompareKey(path: string): string {
  const trimmed = path.trim()
  if (!trimmed) return ""
  const windowsStyle = isWindowsStylePath(trimmed)
  let normalized = windowsStyle ? trimmed.replace(/\\/g, "/") : trimmed
  if (windowsStyle) {
    if (/^\/\/\?\/unc\//i.test(normalized)) {
      normalized = `//${normalized.slice(8)}`
    } else if (/^\/\/\?\/[A-Za-z]:\//.test(normalized)) {
      normalized = normalized.slice(4)
    }
  }
  while (normalized.length > 1 && normalized.endsWith("/")) {
    if (/^[A-Za-z]:\/$/.test(normalized)) {
      break
    }
    normalized = normalized.slice(0, -1)
  }
  return windowsStyle ? normalized.toLowerCase() : normalized
}

function cleanRuleList(rules: readonly string[]): string[] {
  return rules.map((r) => r.trim()).filter((r) => r.length > 0)
}

export function mergeRuleBucket(
  baseRules: readonly string[],
  latestRules: readonly string[],
  editedRules: readonly string[]
): string[] {
  const cleanBase = cleanRuleList(baseRules)
  const cleanLatest = cleanRuleList(latestRules)
  const cleanEdited = cleanRuleList(editedRules)
  const baseSet = new Set(cleanBase)
  const editedSet = new Set(cleanEdited)
  const userRemoved = new Set(cleanBase.filter((r) => !editedSet.has(r)))
  const userAdded = cleanEdited.filter((r) => !baseSet.has(r))
  return appendUniqueRules(
    cleanLatest.filter((r) => !userRemoved.has(r)),
    userAdded
  )
}

function workspaceChangedFromBase(
  baseWs: AntigravityWorkspacePolicy | undefined,
  editedWs: AntigravityWorkspacePolicy
): boolean {
  if (!baseWs) return true
  return (
    !arraysEqual(cleanRuleList(baseWs.allow), cleanRuleList(editedWs.allow)) ||
    !arraysEqual(cleanRuleList(baseWs.ask), cleanRuleList(editedWs.ask)) ||
    !arraysEqual(cleanRuleList(baseWs.deny), cleanRuleList(editedWs.deny))
  )
}

export function mergeWorkspacePolicyChanges(
  base: readonly AntigravityWorkspacePolicy[],
  latest: readonly AntigravityWorkspacePolicy[],
  edited: readonly AntigravityWorkspacePolicy[]
): AntigravityWorkspacePolicy[] {
  const indexByKey = (items: readonly AntigravityWorkspacePolicy[]) => {
    const map = new Map<string, AntigravityWorkspacePolicy>()
    for (const item of items) {
      const key = normalizeWorkspaceCompareKey(item.workspace)
      if (!key || map.has(key)) continue
      map.set(key, item)
    }
    return map
  }

  const baseByKey = indexByKey(base)
  const latestByKey = indexByKey(latest)
  const out: AntigravityWorkspacePolicy[] = []
  const seenKeys = new Set<string>()

  for (const editedWs of edited) {
    const key = normalizeWorkspaceCompareKey(editedWs.workspace)
    if (!key || seenKeys.has(key)) continue
    seenKeys.add(key)

    const baseWs = baseByKey.get(key)
    const latestWs = latestByKey.get(key)
    if (latestWs) {
      const b = baseWs ?? {
        workspace: editedWs.workspace,
        allow: [],
        ask: [],
        deny: [],
      }
      out.push({
        workspace: editedWs.workspace.trim() || latestWs.workspace,
        allow: mergeRuleBucket(b.allow, latestWs.allow, editedWs.allow),
        ask: mergeRuleBucket(b.ask, latestWs.ask, editedWs.ask),
        deny: mergeRuleBucket(b.deny, latestWs.deny, editedWs.deny),
      })
    } else if (!baseWs || workspaceChangedFromBase(baseWs, editedWs)) {
      out.push({
        workspace: editedWs.workspace.trim(),
        allow: cleanRuleList(editedWs.allow),
        ask: cleanRuleList(editedWs.ask),
        deny: cleanRuleList(editedWs.deny),
      })
    }
  }

  for (const latestWs of latest) {
    const key = normalizeWorkspaceCompareKey(latestWs.workspace)
    if (!key || seenKeys.has(key)) continue
    seenKeys.add(key)

    const baseWs = baseByKey.get(key)
    if (!baseWs) {
      out.push({
        workspace: latestWs.workspace,
        allow: cleanRuleList(latestWs.allow),
        ask: cleanRuleList(latestWs.ask),
        deny: cleanRuleList(latestWs.deny),
      })
      continue
    }

    const baseAllowSet = new Set(cleanRuleList(baseWs.allow))
    const baseAskSet = new Set(cleanRuleList(baseWs.ask))
    const baseDenySet = new Set(cleanRuleList(baseWs.deny))
    const addedAllow = cleanRuleList(latestWs.allow).filter(
      (r) => !baseAllowSet.has(r)
    )
    const addedAsk = cleanRuleList(latestWs.ask).filter(
      (r) => !baseAskSet.has(r)
    )
    const addedDeny = cleanRuleList(latestWs.deny).filter(
      (r) => !baseDenySet.has(r)
    )
    if (addedAllow.length > 0 || addedAsk.length > 0 || addedDeny.length > 0) {
      out.push({
        workspace: latestWs.workspace,
        allow: addedAllow,
        ask: addedAsk,
        deny: addedDeny,
      })
    }
  }

  return out
}

function RuleListEditor({
  rules,
  onChange,
  placeholder,
  addLabel,
  removeLabel,
  disabled,
  tone,
}: {
  rules: string[]
  onChange: (rules: string[]) => void
  placeholder: string
  addLabel: string
  removeLabel: string
  disabled: boolean
  tone: "allow" | "ask" | "deny"
}) {
  return (
    <div className="space-y-1.5">
      {rules.map((rule, index) => (
        <div className="flex items-center gap-1.5" key={index}>
          <Input
            className={cn(
              "h-7 flex-1 font-mono text-xs",
              tone === "ask" && "border-amber-500/40",
              tone === "deny" && "border-destructive/40"
            )}
            disabled={disabled}
            onChange={(e) => {
              const next = [...rules]
              next[index] = e.target.value
              onChange(next)
            }}
            placeholder={placeholder}
            value={rule}
          />
          <Button
            aria-label={removeLabel}
            className="h-7 w-7 shrink-0 text-muted-foreground hover:text-destructive"
            disabled={disabled}
            onClick={() => onChange(rules.filter((_, i) => i !== index))}
            size="icon"
            type="button"
            variant="ghost"
          >
            <Trash2 className="h-3.5 w-3.5" />
          </Button>
        </div>
      ))}
      <Button
        className="h-7 gap-1 px-2 text-xs"
        disabled={disabled}
        onClick={() => onChange([...rules, ""])}
        size="sm"
        type="button"
        variant="outline"
      >
        <Plus className="h-3 w-3" />
        {addLabel}
      </Button>
    </div>
  )
}

/** Whether agy pays for calls past the plan's quota with the account's AI
 * credits. A key of the CLI's own `settings.json`, which the user's terminal
 * `agy` shares: no flag or environment variable carries it. `agy acp` reads it
 * since 1.6.2. */
const AGY_USE_CREDITS_SETTING = "useG1Credits"

function usesAiCredits(settingsJson: string | null | undefined): boolean {
  if (!settingsJson) return false
  try {
    const settings: unknown = JSON.parse(settingsJson)
    return (
      typeof settings === "object" &&
      settings !== null &&
      (settings as Record<string, unknown>)[AGY_USE_CREDITS_SETTING] === true
    )
  } catch {
    return false
  }
}
/** A bound model provider's endpoint and key. */
export interface AntigravityGateway {
  url: string
  apiKey: string
}

export interface AntigravityFormValues {
  method: AntigravityAuthMethod
  permissionMode: AntigravityPermissionMode
  sandbox: boolean
  disableTelemetry: boolean
  geminiApiKey: string
  googleApiKey: string
  gcpProject: string
  gcpLocation: string
}

/**
 * Build the env map to persist.
 *
 * Only the credentials the chosen method actually consumes are written; every
 * other one is DELETED rather than left behind. That matters because the
 * method and the credential are not independent here — a `GEMINI_API_KEY` left
 * over from a previous choice would authenticate the user as something they
 * did not pick, and would contradict the method the panel shows. (The launch
 * path scrubs them again for the same reason; this is the half that keeps the
 * stored row honest.)
 *
 * `GOOGLE_CLOUD_PROJECT` / `GOOGLE_CLOUD_LOCATION` are kept only for
 * `agent-platform`, the one method that reads them; Google sign-in takes a
 * Gemini Enterprise plan's project from the plan.
 *
 * `gateway` is what happens to the two `AGY_LLM_GATEWAY_*` keys: a bound model
 * provider's endpoint and key are written to them; `"clear"` deletes both —
 * unbinding, since the URL alone is what puts a launch on the gateway; and
 * `"keep"` leaves them as the raw editor has them (a gateway set there by
 * hand, with no provider bound). A bound save leaves the Google method and
 * its credentials exactly as stored — not even the method a legacy row only
 * infers is written — so switching back finds them as they were; a gateway
 * launch keeps them away from the CLI meanwhile.
 *
 * Unrelated keys are preserved untouched.
 */
export function buildAntigravityEnv(
  prevEnv: Record<string, string>,
  values: AntigravityFormValues,
  gateway: AntigravityGateway | "clear" | "keep" = "keep"
): Record<string, string> {
  const env: Record<string, string> = { ...prevEnv }
  const set = (key: string, value: string) => {
    const trimmed = value.trim()
    if (trimmed) {
      env[key] = trimmed
    } else {
      delete env[key]
    }
  }

  // 与 Kiro 的 `KIRO_TRUST_ALL_TOOLS` / Cursor 的 `CURSOR_FORCE` 保持一致：
  // 两种状态都显式写入（"1" / "0"），确保原始 env 草稿同步准确。
  env[AGY_DANGEROUSLY_SKIP_PERMISSIONS_ENV] =
    values.permissionMode === "turbo" ? "1" : "0"
  env[AGY_SANDBOX_ENV] = values.sandbox ? "1" : "0"
  env[AGY_DISABLE_TELEMETRY_ENV] = values.disableTelemetry ? "1" : "0"
  if (typeof gateway !== "object") {
    env[AGY_AUTH_METHOD_ENV] = values.method
    for (const key of [
      GEMINI_API_KEY_ENV,
      GOOGLE_API_KEY_ENV,
      GOOGLE_CLOUD_PROJECT_ENV,
      GOOGLE_CLOUD_LOCATION_ENV,
    ]) {
      delete env[key]
    }

    if (values.method === "gemini-api-key") {
      set(GEMINI_API_KEY_ENV, values.geminiApiKey)
    }
    if (values.method === "agent-platform") {
      set(GOOGLE_API_KEY_ENV, values.googleApiKey)
      // The API key suppresses project/location server-side, so writing all
      // three would silently ignore two of them. Keep the row matching what the
      // server will actually use.
      if (!values.googleApiKey.trim()) {
        set(GOOGLE_CLOUD_PROJECT_ENV, values.gcpProject)
        set(GOOGLE_CLOUD_LOCATION_ENV, values.gcpLocation)
      }
    }
  }

  if (gateway !== "keep") {
    delete env[AGY_LLM_GATEWAY_URL_ENV]
    delete env[AGY_LLM_GATEWAY_API_KEY_ENV]
  }
  if (typeof gateway === "object") {
    set(AGY_LLM_GATEWAY_URL_ENV, gateway.url)
    set(AGY_LLM_GATEWAY_API_KEY_ENV, gateway.apiKey)
  }

  return env
}

/**
 * Whether the form can produce a working session, and if not, which
 * translation key explains why.
 *
 * These mirror the server's own `auth_required` messages: `gemini-api-key`
 * needs `GEMINI_API_KEY`; `agent-platform` needs `GOOGLE_API_KEY` **or** both a
 * project and a location. `oauth-personal` needs nothing — the server opens a
 * browser.
 */
export function antigravityIncompleteReason(
  values: AntigravityFormValues
): "missingGeminiApiKey" | "missingAgentPlatformConfig" | null {
  const has = (value: string) => value.trim().length > 0
  switch (values.method) {
    case "gemini-api-key":
      return has(values.geminiApiKey) ? null : "missingGeminiApiKey"
    case "agent-platform":
      if (has(values.googleApiKey)) return null
      return has(values.gcpProject) && has(values.gcpLocation)
        ? null
        : "missingAgentPlatformConfig"
    default:
      return null
  }
}

/** A sign-in that produced a link and is waiting to be completed. */
type PendingLogin = AntigravityLoginStart

/**
 * Sign in to Antigravity from a machine that has no browser.
 *
 * The Antigravity CLI's own `agy acp --login` is already the browser-free
 * flow: it prints a Google consent link and waits on stdin for the
 * authorization code (or the full address the browser lands on). This drives
 * that child from the panel — show the link, let the user consent in whatever
 * browser they do have, then write the pasted code back to the process. See
 * `src-tauri/src/acp/antigravity_login.rs`.
 */
function HeadlessSignIn({
  method,
  disabled,
  needsSave,
}: {
  method: AntigravityAuthMethod
  disabled: boolean
  /** The form would satisfy this method but the STORED row does not yet. The
   *  backend signs in with the persisted environment, so consenting now would
   *  only fail at license resolution afterwards. */
  needsSave: boolean
}) {
  const t = useTranslations("AcpAgentSettings")
  const [pending, setPending] = useState<PendingLogin | null>(null)
  const [redirect, setRedirect] = useState("")
  const [outcome, setOutcome] = useState<AntigravityLoginOutcome | null>(null)
  const [busy, setBusy] = useState(false)
  const [copied, setCopied] = useState(false)

  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  // Read by the abandon effect below, which must NOT re-run whenever the
  // pending attempt changes — only when the attempt stops being ours.
  // Synced from `pending` by the layout effect below `currentMethod`.
  const pendingRef = useRef<PendingLogin | null>(null)

  // 唯一负责放弃未完成登录的 cleanup。每个待完成登录背后都有一个等待 stdin 输入的
  // `agy acp --login` 子进程，切换认证方式或关闭设置页时必须通知后端终止该子进程。
  useEffect(() => {
    return () => {
      const abandoned = pendingRef.current
      pendingRef.current = null
      if (!abandoned) return
      void acpAntigravityLoginCancel(abandoned.handle).catch(() => {
        // Best-effort: the attempt times out on its own, and by here there is
        // no surface left to report a failed cancel to.
      })
    }
  }, [method])

  // Kept out of the cleanup above so the reset does not also run on unmount,
  // where a state update would be pointless.
  const shownMethod = useRef(method)
  useEffect(() => {
    if (shownMethod.current === method) return
    shownMethod.current = method
    setPending(null)
    setRedirect("")
    setOutcome(null)
  }, [method])

  // The live method, readable after an await. `start` can be in flight for
  // minutes (the backend spawns the agent and waits for it to print a link),
  // and the effects above only see attempts that have already landed in state
  // — so an answer that arrives late has to be checked against this rather
  // than against the `method` its closure captured.
  const currentMethod = useRef(method)
  // Synced at commit rather than during render. Every reader runs later: the
  // abandon cleanup is a passive effect (layout effects run first), and
  // `stillOurs` is only called after an await.
  useLayoutEffect(() => {
    pendingRef.current = pending
    currentMethod.current = method
  })

  /** Whether a reply that just arrived still belongs on screen. */
  const stillOurs = useCallback(
    (startedFor: AntigravityAuthMethod) =>
      mountedRef.current && currentMethod.current === startedFor,
    []
  )

  const start = useCallback(async () => {
    const startedFor = method
    setBusy(true)
    setOutcome(null)
    setRedirect("")
    try {
      const started = await acpAntigravityLoginStart(startedFor)
      if (!stillOurs(startedFor)) {
        // 面板已关闭或用户切换到其他认证方式时，立即通知后端终止刚启动的
        // `agy acp --login` 子进程，避免遗留后台进程或展示旧认证方式的链接。
        void acpAntigravityLoginCancel(started.handle).catch(() => {})
        return
      }
      setPending(started)
    } catch (e) {
      if (!stillOurs(startedFor)) return
      // NOT `e instanceof Error`: the web transport throws the backend's
      // `{code, message}` JSON verbatim (`web-transport.ts`), so `String(e)`
      // renders "[object Object]" — and does it precisely in server mode,
      // which is the deployment this whole section exists for. Every
      // actionable message ("Google Antigravity is not installed", "no
      // sign-in is waiting") would be lost exactly where it is needed most.
      toast.error(
        `${t("antigravity.headless.startFailed")}: ${toErrorMessage(e)}`
      )
    } finally {
      if (mountedRef.current) setBusy(false)
    }
  }, [method, stillOurs, t])

  const finish = useCallback(async () => {
    if (!pending) return
    const startedFor = method
    setBusy(true)
    try {
      const result = await acpAntigravityLoginFinish(pending.handle, redirect)
      // No cancel needed on the late path, unlike `start`: the backend takes
      // and kills the attempt on every outcome, so there is nothing left to
      // strand — only a verdict that no longer describes what is on screen.
      if (!stillOurs(startedFor)) return
      setOutcome(result)
      if (result.signedIn) {
        toast.success(t("antigravity.headless.signedIn"))
      }
      if (!result.retryable) {
        // The code went out, and `agy acp --login` consumes it and exits — so
        // the link on screen is spent whether or not the sign-in worked.
        // Leaving the paste box would invite a second attempt that could only
        // fail. `retryable` marks the one case where it is still live: codeg
        // rejected the paste before sending anything.
        pendingRef.current = null
        setPending(null)
        setRedirect("")
      }
    } catch (e) {
      if (!stillOurs(startedFor)) return
      setOutcome({
        signedIn: false,
        message: toErrorMessage(e),
        // The call never reached a verdict, so nothing is known about the
        // attempt. Keeping the form is the recoverable read: a retry either
        // works, or the backend answers "no sign-in is waiting" in plain
        // words. Clearing it would strand a still-live attempt.
        retryable: true,
      })
    } finally {
      if (mountedRef.current) setBusy(false)
    }
  }, [method, pending, redirect, stillOurs, t])

  const cancel = useCallback(async () => {
    if (!pending) return
    const handle = pending.handle
    // Clearing `pendingRef` here is what keeps the abandon effect from
    // cancelling the same handle a second time when the panel later unmounts.
    pendingRef.current = null
    setPending(null)
    setRedirect("")
    setOutcome(null)
    await acpAntigravityLoginCancel(handle).catch(() => {})
  }, [pending])

  const copyLink = useCallback(async () => {
    if (!pending) return
    if (await copyTextToClipboard(pending.authUrl)) {
      setCopied(true)
      window.setTimeout(() => {
        if (mountedRef.current) setCopied(false)
      }, 1500)
    }
  }, [pending])

  return (
    <div className="space-y-2 border-t pt-3">
      <div>
        <p className="text-xs font-medium">{t("antigravity.headless.title")}</p>
        <p className="mt-0.5 text-2xs text-muted-foreground">
          {t("antigravity.headless.description")}
        </p>
      </div>

      {pending ? (
        <div className="space-y-2">
          <div className="space-y-1">
            <p className="text-2xs text-muted-foreground">
              {t("antigravity.headless.step1")}
            </p>
            <div className="flex items-start gap-1.5">
              <code className="block flex-1 overflow-x-auto rounded bg-muted px-2 py-1 font-mono text-3xs whitespace-nowrap text-muted-foreground">
                {pending.authUrl}
              </code>
              <Button
                className="h-7 w-7 shrink-0"
                onClick={() => void copyLink()}
                size="icon"
                title={t("antigravity.headless.copyLink")}
                type="button"
                variant="ghost"
              >
                {copied ? (
                  <Check className="size-3.5" />
                ) : (
                  <Copy className="size-3.5" />
                )}
              </Button>
              {/* The one case where opening it here is useful: a DESKTOP codeg
                  driving a remote agent, or a user browsing the server's panel
                  from their laptop. On the headless host itself it is inert,
                  which is what the copy button beside it is for. */}
              <Button
                asChild
                className="h-7 w-7 shrink-0"
                size="icon"
                variant="ghost"
              >
                <BrowserLink
                  href={pending.authUrl}
                  title={t("antigravity.headless.openLink")}
                >
                  <ExternalLink className="size-3.5" />
                </BrowserLink>
              </Button>
            </div>
          </div>

          <div className="space-y-1">
            <p className="text-2xs text-muted-foreground">
              {t("antigravity.headless.step2", {
                redirectUri: pending.redirectUri,
              })}
            </p>
            <Input
              className="h-7 text-xs"
              disabled={busy}
              onChange={(e) => setRedirect(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && redirect.trim() && !busy) {
                  e.preventDefault()
                  void finish()
                }
              }}
              placeholder={`${pending.redirectUri}?state=...&code=...`}
              value={redirect}
            />
          </div>

          <div className="flex items-center justify-end gap-1.5">
            <Button
              className="h-7 px-2.5 text-xs"
              disabled={busy}
              onClick={() => void cancel()}
              size="sm"
              type="button"
              variant="ghost"
            >
              {t("antigravity.headless.cancel")}
            </Button>
            <Button
              className="h-7 gap-1.5 px-2.5 text-xs"
              disabled={busy || !redirect.trim()}
              onClick={() => void finish()}
              size="sm"
              type="button"
            >
              {busy ? <Loader2 className="size-3.5 animate-spin" /> : null}
              {t("antigravity.headless.complete")}
            </Button>
          </div>
        </div>
      ) : (
        <div className="space-y-1.5">
          {needsSave ? (
            <p className="text-2xs text-amber-600 dark:text-amber-400">
              {t("antigravity.headless.saveFirst")}
            </p>
          ) : null}
          <Button
            className="h-7 gap-1.5 px-2.5 text-xs"
            disabled={disabled || busy}
            onClick={() => void start()}
            size="sm"
            type="button"
            variant="outline"
          >
            {busy ? <Loader2 className="size-3.5 animate-spin" /> : null}
            {t("antigravity.headless.start")}
          </Button>
        </div>
      )}

      {outcome ? (
        <div
          className={
            outcome.signedIn
              ? "space-y-1 rounded-md border border-emerald-500/40 bg-emerald-500/5 p-2"
              : "space-y-1 rounded-md border border-amber-500/40 bg-amber-500/5 p-2"
          }
        >
          <p
            className={
              outcome.signedIn
                ? "text-2xs text-emerald-600 dark:text-emerald-400"
                : "text-2xs text-amber-600 dark:text-amber-400"
            }
          >
            {outcome.signedIn
              ? t("antigravity.headless.signedIn")
              : t("antigravity.headless.failed")}
          </p>
          {outcome.message ? (
            <p className="text-3xs text-muted-foreground">{outcome.message}</p>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

/**
 * Discard the account Antigravity is signed in as.
 *
 * The other half of signing in. Antigravity refreshes its cached credential by
 * itself, so once one exists every session silently reuses that account.
 * Nothing the user can reach from outside codeg fixes it either: the CLI keeps
 * it in the system keyring (or its file fallback), which survives
 * reinstalling codeg. The backend drives the CLI's own ACP `logout`.
 *
 * Only for the two OAuth methods. The API-key methods read their credential from
 * the environment on every request, so there is nothing stored to discard.
 */
function SignOut({ disabled }: { disabled: boolean }) {
  const t = useTranslations("AcpAgentSettings")
  const [busy, setBusy] = useState(false)
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const signOut = useCallback(async () => {
    setBusy(true)
    try {
      await acpAntigravitySignOut()
      if (!mountedRef.current) return
      toast.success(t("antigravity.signOut.done"))
    } catch (e) {
      // NOT `String(e)`: the web transport throws the backend's `{code,
      // message}` JSON verbatim, and this is the deployment where the
      // actionable text ("Google Antigravity is not installed") matters most.
      toast.error(`${t("antigravity.signOut.failed")}: ${toErrorMessage(e)}`)
    } finally {
      if (mountedRef.current) setBusy(false)
    }
  }, [t])

  return (
    <div className="flex items-start justify-between gap-2 border-t pt-3">
      <div className="min-w-0">
        <p className="text-xs font-medium">{t("antigravity.signOut.title")}</p>
        <p className="mt-0.5 text-2xs text-muted-foreground">
          {t("antigravity.signOut.description")}
        </p>
      </div>
      <Button
        className="h-7 shrink-0 gap-1.5 px-2.5 text-xs"
        disabled={disabled || busy}
        onClick={() => void signOut()}
        size="sm"
        type="button"
        variant="outline"
      >
        {busy ? <Loader2 className="size-3.5 animate-spin" /> : null}
        {t("antigravity.signOut.action")}
      </Button>
    </div>
  )
}

/**
 * Google Antigravity (`agy acp`) 的专用配置面板。
 *
 * 登录凭据由 Antigravity CLI 自身管理（系统钥匙串或文件回退）；此面板负责选择
 * 认证方式、过滤/透传对应的环境变量（`GEMINI_API_KEY` / `GOOGLE_*`），并驱动
 * `agy acp --login` 与 ACP `logout`。
 *
 * 模型来源也可以改成一个模型供应商的 OpenAI Chat 或 Gemini 接口：`agy acp` 会把模型列表与每个
 * 回合都发到 `AGY_LLM_GATEWAY_URL`，此时 Google 认证设置原样保留、但不生效。
 *
 * 模型与会话模式不放在此处：`agy acp` 通过标准 ACP `configOptions` 上报，
 * 由输入框选择器按会话独立管理。
 */
export function AntigravityConfigPanel({
  agent,
  saving,
  providers,
  onSaveEnv,
  onSaved,
  onAffectedSessions,
}: {
  agent: AcpAgentInfo
  saving: boolean
  /** The model providers serving an OpenAI Chat or Gemini endpoint. */
  providers: readonly ModelProviderInfo[]
  onSaveEnv: (
    env: Record<string, string>,
    enabled: boolean,
    binding: ProviderBindingArgs | null
  ) => Promise<unknown>
  onSaved: () => void
  onAffectedSessions?: (count: number) => void
}) {
  const t = useTranslations("AcpAgentSettings")
  const tProviders = useTranslations("ModelProviderSettings")

  // Where the models come from: Google (sign-in or a Google key), or a model
  // provider's endpoint.
  const [source, setSource] = useState<"google" | "model_provider">(() =>
    agent.model_provider_id != null ? "model_provider" : "google"
  )
  const [providerId, setProviderId] = useState<number | null>(
    () => agent.model_provider_id ?? null
  )
  const provider =
    providers.find((p) => p.id === providerId) ??
    (source === "model_provider" ? (providers[0] ?? null) : null)
  // The format: the stored one while the provider serves it, else OpenAI
  // Chat Completions before Gemini (`provider-binding.ts`).
  const [protocolChoice, setProtocolChoice] = useState<ProviderProtocol | null>(
    () => agent.model_provider_protocol ?? null
  )
  const { protocol, protocols, providerUrl } = useMemo(() => {
    const protocol = effectiveProtocol("antigravity", provider, protocolChoice)
    return {
      protocol,
      protocols: provider ? sharedProtocols("antigravity", provider) : [],
      providerUrl:
        provider && protocol ? (endpointUrl(provider, protocol) ?? "") : "",
    }
  }, [provider, protocolChoice])
  const bound = source === "model_provider"
  const providerModelsInput = useMemo(
    () =>
      bound && provider && protocol && providerUrl
        ? {
            protocol: modelsProtocolOf(protocol),
            baseUrl: providerUrl,
            providerId: provider.id,
            keyHeader: "bearer" as const,
          }
        : null,
    [bound, protocol, provider, providerUrl]
  )
  // Edits are kept per provider: the rows follow the provider shown, and
  // are worked out afresh whenever that changes (a pick, an import that made
  // the bound one unusable, a list that arrived late).
  const [levelEdits, setLevelEdits] = useState<LevelRows>(() =>
    levelRowsFor(agent, provider)
  )
  const shownLevels =
    levelEdits.providerId === (provider?.id ?? null)
      ? levelEdits
      : levelRowsFor(agent, provider)
  const levelRows = shownLevels.rows
  const levelsOwned = shownLevels.owned

  const [method, setMethod] = useState<AntigravityAuthMethod>(() =>
    inferAntigravityMethod(agent.env)
  )
  const [permissionMode, setPermissionMode] =
    useState<AntigravityPermissionMode>(() =>
      antigravityPermissionModeFromEnv(agent.env)
    )
  const [sandbox, setSandbox] = useState(() =>
    knobOn(agent.env, AGY_SANDBOX_ENV)
  )
  const [disableTelemetry, setDisableTelemetry] = useState(() =>
    knobOn(agent.env, AGY_DISABLE_TELEMETRY_ENV)
  )
  const [aiCredits, setAiCredits] = useState(() =>
    usesAiCredits(agent.config_json)
  )
  const [geminiApiKey, setGeminiApiKey] = useState(
    () => agent.env[GEMINI_API_KEY_ENV] ?? ""
  )
  const [googleApiKey, setGoogleApiKey] = useState(
    () => agent.env[GOOGLE_API_KEY_ENV] ?? ""
  )
  const [gcpProject, setGcpProject] = useState(
    () => agent.env[GOOGLE_CLOUD_PROJECT_ENV] ?? ""
  )
  const [gcpLocation, setGcpLocation] = useState(
    () => agent.env[GOOGLE_CLOUD_LOCATION_ENV] ?? ""
  )
  const [showKey, setShowKey] = useState(false)
  const [savingForm, setSavingForm] = useState(false)

  const persistedSettings = useMemo(
    () =>
      antigravitySettingsFromAgent({
        antigravity_settings: agent.antigravity_settings,
        config_json: agent.config_json,
      }),
    [agent.antigravity_settings, agent.config_json]
  )
  const [allowRules, setAllowRules] = useState<string[]>(
    () => persistedSettings.permissions_allow
  )
  const [askRules, setAskRules] = useState<string[]>(
    () => persistedSettings.permissions_ask
  )
  const [denyRules, setDenyRules] = useState<string[]>(
    () => persistedSettings.permissions_deny
  )
  const [toolPermission, setToolPermission] = useState<string>(
    () => persistedSettings.tool_permission ?? ""
  )
  const [allowNonWorkspaceAccess, setAllowNonWorkspaceAccess] =
    useState<boolean>(
      () => persistedSettings.allow_non_workspace_access ?? false
    )

  const persistedSettingsRef = useRef(persistedSettings)
  const seededSettings = useRef(persistedSettings)
  const allowRulesDirty = useRef(false)
  const askRulesDirty = useRef(false)
  const denyRulesDirty = useRef(false)
  const toolPermissionDirty = useRef(false)
  const allowNonWorkspaceAccessDirty = useRef(false)
  useEffect(() => {
    persistedSettingsRef.current = persistedSettings
    const prev = seededSettings.current
    const nextSeeded: AntigravitySettings = { ...prev }
    let changed = false

    if (
      !arraysEqual(prev.permissions_allow, persistedSettings.permissions_allow)
    ) {
      changed = true
      if (!allowRulesDirty.current) {
        nextSeeded.permissions_allow = persistedSettings.permissions_allow
        setAllowRules(persistedSettings.permissions_allow)
      }
    }
    if (!arraysEqual(prev.permissions_ask, persistedSettings.permissions_ask)) {
      changed = true
      if (!askRulesDirty.current) {
        nextSeeded.permissions_ask = persistedSettings.permissions_ask
        setAskRules(persistedSettings.permissions_ask)
      }
    }
    if (
      !arraysEqual(prev.permissions_deny, persistedSettings.permissions_deny)
    ) {
      changed = true
      if (!denyRulesDirty.current) {
        nextSeeded.permissions_deny = persistedSettings.permissions_deny
        setDenyRules(persistedSettings.permissions_deny)
      }
    }
    if (prev.tool_permission !== persistedSettings.tool_permission) {
      changed = true
      if (!toolPermissionDirty.current) {
        nextSeeded.tool_permission = persistedSettings.tool_permission
        setToolPermission(persistedSettings.tool_permission ?? "")
      }
    }
    if (
      prev.allow_non_workspace_access !==
      persistedSettings.allow_non_workspace_access
    ) {
      changed = true
      if (!allowNonWorkspaceAccessDirty.current) {
        nextSeeded.allow_non_workspace_access =
          persistedSettings.allow_non_workspace_access
        setAllowNonWorkspaceAccess(
          persistedSettings.allow_non_workspace_access ?? false
        )
      }
    }

    if (changed) {
      seededSettings.current = nextSeeded
    }
  }, [persistedSettings])

  const settingsValues = {
    allowRules,
    askRules,
    denyRules,
    toolPermission,
    allowNonWorkspaceAccess,
  }
  const settingsRef = useRef(settingsValues)
  useEffect(() => {
    settingsRef.current = settingsValues
  })

  const [highRiskGuard, setHighRiskGuard] = useState<boolean>(true)
  const [workspaces, setWorkspaces] = useState<AntigravityWorkspacePolicy[]>([])
  const [knownFolders, setKnownFolders] = useState<FolderInfo[]>([])
  const [newWorkspaceInput, setNewWorkspaceInput] = useState("")
  const seededPolicyRef = useRef<AntigravityCodegPolicy | null>(null)
  const highRiskGuardDirty = useRef(false)
  const workspacesDirty = useRef(false)
  const policyValues = { highRiskGuard, workspaces }
  const policyRef = useRef(policyValues)
  useEffect(() => {
    policyRef.current = policyValues
  })
  const markHighRiskGuardDirty = () => {
    highRiskGuardDirty.current = true
  }
  const markWorkspacesDirty = () => {
    workspacesDirty.current = true
  }
  // Why the stored project policy could not be read, or null. While set, the
  // guard switch and workspace editor are replaced by an error with Retry /
  // Reset, so nothing is edited (and later saved) on top of a policy that was
  // never loaded.
  const [policyLoadError, setPolicyLoadError] = useState<string | null>(null)
  const [policyLoading, setPolicyLoading] = useState(
    () => typeof acpAntigravityGetPolicy === "function"
  )
  const [policyRecovering, setPolicyRecovering] = useState(false)
  const [policyResetOpen, setPolicyResetOpen] = useState(false)
  const applyLoadedPolicy = useCallback((policy: AntigravityCodegPolicy) => {
    seededPolicyRef.current = policy
    if (!highRiskGuardDirty.current) {
      setHighRiskGuard(policy.high_risk_guard)
    }
    if (!workspacesDirty.current) {
      setWorkspaces(policy.workspaces)
    }
  }, [])

  useEffect(() => {
    let cancelled = false
    const policyPromise: Promise<{
      policy: AntigravityCodegPolicy | null
      error: string | null
    }> =
      typeof acpAntigravityGetPolicy === "function"
        ? acpAntigravityGetPolicy().then(
            (policy) => ({ policy, error: null }),
            (e: unknown) => ({ policy: null, error: toErrorMessage(e) })
          )
        : Promise.resolve({ policy: null, error: null })
    const foldersPromise =
      typeof listFolders === "function"
        ? listFolders().catch(() => [])
        : Promise.resolve([])

    void Promise.all([policyPromise, foldersPromise]).then(
      ([loaded, folders]) => {
        if (cancelled) return
        if (loaded.error !== null) {
          highRiskGuardDirty.current = false
          workspacesDirty.current = false
        }
        if (loaded.policy) {
          applyLoadedPolicy(loaded.policy)
        }
        setPolicyLoadError(loaded.error)
        setPolicyLoading(false)
        if (Array.isArray(folders)) {
          setKnownFolders(folders)
        }
      }
    )
    return () => {
      cancelled = true
    }
  }, [applyLoadedPolicy])

  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const retryPolicyLoad = useCallback(async () => {
    setPolicyRecovering(true)
    try {
      const policy = await acpAntigravityGetPolicy()
      if (!mountedRef.current) return
      applyLoadedPolicy(policy)
      setPolicyLoadError(null)
    } catch (e) {
      if (mountedRef.current) setPolicyLoadError(toErrorMessage(e))
    } finally {
      if (mountedRef.current) setPolicyRecovering(false)
    }
  }, [applyLoadedPolicy])

  // Explicit recovery from an unreadable stored policy: replace it with an
  // empty rule set (guard on). The backend only skips reading the stored
  // value for this `replace` patch.
  const resetStoredPolicy = useCallback(async () => {
    setPolicyRecovering(true)
    try {
      const policy = await acpAntigravityUpdatePolicy({
        high_risk_guard: true,
        workspaces: [],
        replace: true,
      })
      highRiskGuardDirty.current = false
      workspacesDirty.current = false
      if (!mountedRef.current) return
      applyLoadedPolicy(policy)
      setPolicyLoadError(null)
      toast.success(t("antigravity.policyResetDone"))
    } catch (e) {
      toast.error(
        `${t("toasts.saveAntigravityConfigFailed")}: ${toErrorMessage(e)}`
      )
    } finally {
      if (mountedRef.current) setPolicyRecovering(false)
    }
  }, [applyLoadedPolicy, t])

  // Re-seed when the persisted row changes UNDER the panel (the settings page
  // refetches after every save, and another window can rewrite it). Edits in
  // progress win: `dirty` is a ref set by the change handlers rather than a
  // comparison against current state, because that state must NOT be a
  // dependency — between a save completing and the refresh it triggers, the
  // form already holds what was stored while `agent` still holds the pre-save
  // values, and a re-run would revert the save on screen.
  const persisted = useMemo(
    () => ({
      method: inferAntigravityMethod(agent.env),
      permissionMode: antigravityPermissionModeFromEnv(agent.env),
      sandbox: knobOn(agent.env, AGY_SANDBOX_ENV),
      disableTelemetry: knobOn(agent.env, AGY_DISABLE_TELEMETRY_ENV),
      aiCredits: usesAiCredits(agent.config_json),
      geminiApiKey: agent.env[GEMINI_API_KEY_ENV] ?? "",
      googleApiKey: agent.env[GOOGLE_API_KEY_ENV] ?? "",
      gcpProject: agent.env[GOOGLE_CLOUD_PROJECT_ENV] ?? "",
      gcpLocation: agent.env[GOOGLE_CLOUD_LOCATION_ENV] ?? "",
      providerId: agent.model_provider_id ?? null,
      protocol: agent.model_provider_protocol ?? null,
      bindingModel: agent.model_provider_model ?? null,
    }),
    [
      agent.env,
      agent.config_json,
      agent.model_provider_id,
      agent.model_provider_protocol,
      agent.model_provider_model,
    ]
  )
  const seeded = useRef(persisted)
  // What agy's settings file holds, as last read or written: right after a
  // save, `persisted` is still the reading before it.
  const storedAiCredits = useRef(persisted.aiCredits)
  const dirty = useRef(false)
  useEffect(() => {
    const previous = seeded.current
    const changed =
      previous.method !== persisted.method ||
      previous.permissionMode !== persisted.permissionMode ||
      previous.sandbox !== persisted.sandbox ||
      previous.disableTelemetry !== persisted.disableTelemetry ||
      previous.aiCredits !== persisted.aiCredits ||
      previous.geminiApiKey !== persisted.geminiApiKey ||
      previous.googleApiKey !== persisted.googleApiKey ||
      previous.gcpProject !== persisted.gcpProject ||
      previous.gcpLocation !== persisted.gcpLocation ||
      previous.providerId !== persisted.providerId ||
      previous.protocol !== persisted.protocol ||
      previous.bindingModel !== persisted.bindingModel
    if (!changed) return
    seeded.current = persisted
    if (previous.aiCredits !== persisted.aiCredits) {
      storedAiCredits.current = persisted.aiCredits
    }
    if (dirty.current) return
    setMethod(persisted.method)
    setPermissionMode(persisted.permissionMode)
    setSandbox(persisted.sandbox)
    setDisableTelemetry(persisted.disableTelemetry)
    setAiCredits(persisted.aiCredits)
    setGeminiApiKey(persisted.geminiApiKey)
    setGoogleApiKey(persisted.googleApiKey)
    setGcpProject(persisted.gcpProject)
    setGcpLocation(persisted.gcpLocation)
    setSource(persisted.providerId != null ? "model_provider" : "google")
    setProviderId(persisted.providerId)
    setProtocolChoice(persisted.protocol)
    setLevelEdits({ providerId: undefined, rows: [], owned: false })
  }, [persisted])

  // One object per set of values: `save` tells whether the form was edited
  // while the request was out.
  const values = useMemo<AntigravityFormValues>(
    () => ({
      method,
      permissionMode,
      sandbox,
      disableTelemetry,
      geminiApiKey,
      googleApiKey,
      gcpProject,
      gcpLocation,
    }),
    [
      method,
      permissionMode,
      sandbox,
      disableTelemetry,
      geminiApiKey,
      googleApiKey,
      gcpProject,
      gcpLocation,
    ]
  )
  const valuesRef = useRef(values)
  useEffect(() => {
    valuesRef.current = values
  })

  const aiCreditsRef = useRef(aiCredits)
  useEffect(() => {
    aiCreditsRef.current = aiCredits
  })
  // Only a Google sign-in has AI credits.
  const offersAiCredits = !bound && method === "oauth-personal"

  const incomplete = antigravityIncompleteReason(values)
  // 登录启动时后端使用的是已持久化的数据库配置，而非当前表单草稿；
  // 如果认证方式或必填项尚未保存，先提示用户保存再开始登录。
  const persistedIncomplete =
    method !== persisted.method
      ? "unsavedMethod"
      : antigravityIncompleteReason({ ...persisted, method })

  const save = useCallback(async () => {
    if (bound && (!provider || !protocol)) return
    setSavingForm(true)
    const submitted = valuesRef.current
    const submittedCredits = aiCreditsRef.current
    const submittedSettings = settingsRef.current
    const submittedPolicy = policyRef.current
    const shouldSaveAllowRules = allowRulesDirty.current
    const shouldSaveAskRules = askRulesDirty.current
    const shouldSaveDenyRules = denyRulesDirty.current
    const shouldSaveToolPermission = toolPermissionDirty.current
    const shouldSaveAllowNonWorkspace = allowNonWorkspaceAccessDirty.current
    const shouldSaveSettings =
      shouldSaveAllowRules ||
      shouldSaveAskRules ||
      shouldSaveDenyRules ||
      shouldSaveToolPermission ||
      shouldSaveAllowNonWorkspace
    const shouldSaveHighRiskGuard = highRiskGuardDirty.current
    const shouldSaveWorkspaces = workspacesDirty.current
    const shouldSavePolicy = shouldSaveHighRiskGuard || shouldSaveWorkspaces
    const prevEnv = agent.env
    const prevBinding: ProviderBindingArgs | null =
      agent.model_provider_id != null
        ? {
            modelProviderId: agent.model_provider_id,
            modelProviderProtocol: agent.model_provider_protocol ?? null,
            modelProviderModel: agent.model_provider_model ?? null,
          }
        : null
    try {
      // First: the backend refuses a settings file it cannot parse, and
      // nothing else should have been saved by then.
      if (offersAiCredits && submittedCredits !== storedAiCredits.current) {
        await acpUpdateAgentConfig(agent.agent_type, {
          config_json: JSON.stringify({
            [AGY_USE_CREDITS_SETTING]: submittedCredits,
          }),
        })
        storedAiCredits.current = submittedCredits
      }
      if (bound && provider && protocol) {
        const env = buildAntigravityEnv(agent.env, submitted, {
          url: providerUrl,
          apiKey: provider.api_key,
        })
        // The default model is the bound provider's. Moving to another one
        // drops a default the list these rows make does not include: the
        // launch would lead that list with it, opening sessions on a model
        // the new provider may not serve. (With no level declared there is
        // no such list; the gateway's own applies.)
        const defaultModel = env[AGY_ACP_DEFAULT_MODEL_ENV]?.trim() || undefined
        if (
          defaultModel &&
          provider.id !== agent.model_provider_id &&
          antigravityRowsReplaceList(levelRows) &&
          !antigravityRowsList(levelRows, defaultModel)
        ) {
          delete env[AGY_ACP_DEFAULT_MODEL_ENV]
        }
        await onSaveEnv(env, agent.enabled, {
          modelProviderId: provider.id,
          modelProviderProtocol: protocol,
          modelProviderModel: serializeAntigravityBindingModel({
            default: env[AGY_ACP_DEFAULT_MODEL_ENV]?.trim() || undefined,
            models: levelsOwned || levelRows.length > 0 ? levelRows : undefined,
          }),
        })
      } else {
        // Unbinding drops the provider's gateway; with nothing bound, a
        // gateway the raw editor holds is the user's and stays.
        await onSaveEnv(
          buildAntigravityEnv(
            agent.env,
            submitted,
            agent.model_provider_id != null ? "clear" : "keep"
          ),
          agent.enabled,
          null
        )
      }

      let rollbackStructured: AntigravityStructuredConfig | null = null
      let prevSeededSettingsSnapshot: AntigravitySettings | null = null
      if (shouldSaveSettings) {
        try {
          let latestNativeSettings = persistedSettingsRef.current
          if (
            shouldSaveAllowRules ||
            shouldSaveAskRules ||
            shouldSaveDenyRules
          ) {
            const latestAgents =
              typeof acpListAgents === "function"
                ? await acpListAgents().catch(() => null)
                : null
            const latestAgent = Array.isArray(latestAgents)
              ? latestAgents.find((a) => a.agent_type === agent.agent_type)
              : undefined
            if (latestAgent) {
              latestNativeSettings = antigravitySettingsFromAgent(latestAgent)
            }
          }

          const mergedAllow = shouldSaveAllowRules
            ? mergeRuleBucket(
                seededSettings.current.permissions_allow,
                latestNativeSettings.permissions_allow,
                submittedSettings.allowRules
              )
            : undefined
          const mergedAsk = shouldSaveAskRules
            ? mergeRuleBucket(
                seededSettings.current.permissions_ask,
                latestNativeSettings.permissions_ask,
                submittedSettings.askRules
              )
            : undefined
          const mergedDeny = shouldSaveDenyRules
            ? mergeRuleBucket(
                seededSettings.current.permissions_deny,
                latestNativeSettings.permissions_deny,
                submittedSettings.denyRules
              )
            : undefined

          const structuredPatch: AntigravityStructuredConfig = {
            ...(mergedAllow !== undefined
              ? { permissionsAllow: mergedAllow }
              : {}),
            ...(mergedAsk !== undefined ? { permissionsAsk: mergedAsk } : {}),
            ...(mergedDeny !== undefined
              ? { permissionsDeny: mergedDeny }
              : {}),
            ...(shouldSaveToolPermission
              ? { toolPermission: submittedSettings.toolPermission }
              : {}),
            ...(shouldSaveAllowNonWorkspace
              ? {
                  allowNonWorkspaceAccess:
                    submittedSettings.allowNonWorkspaceAccess,
                }
              : {}),
          }
          const affected = await acpUpdateAgentConfig(agent.agent_type, {
            antigravity_structured: structuredPatch,
          })
          onAffectedSessions?.(affected)

          prevSeededSettingsSnapshot = seededSettings.current
          rollbackStructured = {
            ...(mergedAllow !== undefined
              ? { permissionsAllow: latestNativeSettings.permissions_allow }
              : {}),
            ...(mergedAsk !== undefined
              ? { permissionsAsk: latestNativeSettings.permissions_ask }
              : {}),
            ...(mergedDeny !== undefined
              ? { permissionsDeny: latestNativeSettings.permissions_deny }
              : {}),
            ...(shouldSaveToolPermission
              ? { toolPermission: latestNativeSettings.tool_permission ?? null }
              : {}),
            ...(shouldSaveAllowNonWorkspace
              ? {
                  allowNonWorkspaceAccess:
                    latestNativeSettings.allow_non_workspace_access,
                }
              : {}),
          }

          const nextSeeded: AntigravitySettings = { ...seededSettings.current }
          if (
            mergedAllow !== undefined &&
            settingsRef.current.allowRules === submittedSettings.allowRules
          ) {
            allowRulesDirty.current = false
            nextSeeded.permissions_allow = mergedAllow
            if (mountedRef.current) setAllowRules(mergedAllow)
          }
          if (
            mergedAsk !== undefined &&
            settingsRef.current.askRules === submittedSettings.askRules
          ) {
            askRulesDirty.current = false
            nextSeeded.permissions_ask = mergedAsk
            if (mountedRef.current) setAskRules(mergedAsk)
          }
          if (
            mergedDeny !== undefined &&
            settingsRef.current.denyRules === submittedSettings.denyRules
          ) {
            denyRulesDirty.current = false
            nextSeeded.permissions_deny = mergedDeny
            if (mountedRef.current) setDenyRules(mergedDeny)
          }
          if (
            shouldSaveToolPermission &&
            settingsRef.current.toolPermission ===
              submittedSettings.toolPermission
          ) {
            toolPermissionDirty.current = false
            nextSeeded.tool_permission =
              submittedSettings.toolPermission || null
          }
          if (
            shouldSaveAllowNonWorkspace &&
            settingsRef.current.allowNonWorkspaceAccess ===
              submittedSettings.allowNonWorkspaceAccess
          ) {
            allowNonWorkspaceAccessDirty.current = false
            nextSeeded.allow_non_workspace_access =
              submittedSettings.allowNonWorkspaceAccess
          }
          seededSettings.current = nextSeeded
        } catch (configError) {
          await onSaveEnv(prevEnv, agent.enabled, prevBinding).catch(() => {})
          throw configError
        }
      }

      if (
        shouldSavePolicy &&
        typeof acpAntigravityUpdatePolicy === "function"
      ) {
        try {
          const patch: AntigravityCodegPolicyPatch = {}
          if (shouldSaveHighRiskGuard) {
            patch.high_risk_guard = submittedPolicy.highRiskGuard
          }
          if (shouldSaveWorkspaces) {
            // A failed read aborts the save: merging into rules we could not
            // read would drop other workspaces' entries.
            const latestPolicy =
              typeof acpAntigravityGetPolicy === "function"
                ? await acpAntigravityGetPolicy()
                : null
            patch.workspaces =
              latestPolicy && Array.isArray(latestPolicy.workspaces)
                ? mergeWorkspacePolicyChanges(
                    seededPolicyRef.current?.workspaces ?? [],
                    latestPolicy.workspaces,
                    submittedPolicy.workspaces
                  )
                : submittedPolicy.workspaces
          }
          const savedPolicy = await acpAntigravityUpdatePolicy(patch)
          const syncHighRiskGuard =
            (!shouldSaveHighRiskGuard && !highRiskGuardDirty.current) ||
            (shouldSaveHighRiskGuard &&
              policyRef.current.highRiskGuard === submittedPolicy.highRiskGuard)
          const syncWorkspaces =
            (!shouldSaveWorkspaces && !workspacesDirty.current) ||
            (shouldSaveWorkspaces &&
              policyRef.current.workspaces === submittedPolicy.workspaces)
          seededPolicyRef.current = {
            ...(seededPolicyRef.current ?? savedPolicy),
            ...(syncHighRiskGuard
              ? { high_risk_guard: savedPolicy.high_risk_guard }
              : {}),
            ...(syncWorkspaces ? { workspaces: savedPolicy.workspaces } : {}),
          }
          if (mountedRef.current) {
            if (syncHighRiskGuard) {
              setHighRiskGuard(savedPolicy.high_risk_guard)
            }
            if (syncWorkspaces) {
              setWorkspaces(savedPolicy.workspaces)
            }
          }
        } catch (policyError) {
          if (rollbackStructured !== null) {
            await acpUpdateAgentConfig(agent.agent_type, {
              antigravity_structured: rollbackStructured,
            }).catch(() => {})
            if (prevSeededSettingsSnapshot !== null) {
              seededSettings.current = prevSeededSettingsSnapshot
            }
            if (shouldSaveAllowRules) allowRulesDirty.current = true
            if (shouldSaveAskRules) askRulesDirty.current = true
            if (shouldSaveDenyRules) denyRulesDirty.current = true
            if (shouldSaveToolPermission) toolPermissionDirty.current = true
            if (shouldSaveAllowNonWorkspace) {
              allowNonWorkspaceAccessDirty.current = true
            }
          }
          await onSaveEnv(prevEnv, agent.enabled, prevBinding).catch(() => {})
          throw policyError
        }
      }

      // Only the exact values that just landed stop counting as an unsaved
      // edit: the form stays editable while the request is in flight, so
      // anything changed since is NEWER than what was stored.
      if (
        antigravityFormValuesEqual(valuesRef.current, submitted) &&
        aiCreditsRef.current === submittedCredits
      ) {
        dirty.current = false
      }
      if (
        shouldSaveHighRiskGuard &&
        policyRef.current.highRiskGuard === submittedPolicy.highRiskGuard
      ) {
        highRiskGuardDirty.current = false
      }
      if (
        shouldSaveWorkspaces &&
        policyRef.current.workspaces === submittedPolicy.workspaces
      ) {
        workspacesDirty.current = false
      }

      toast.success(t("toasts.antigravitySaved"))
      onSaved()
    } catch (e) {
      toast.error(
        `${t("toasts.saveAntigravityConfigFailed")}: ${toErrorMessage(e)}`
      )
    } finally {
      if (mountedRef.current) setSavingForm(false)
    }
  }, [
    agent.agent_type,
    agent.enabled,
    agent.env,
    agent.model_provider_id,
    agent.model_provider_model,
    agent.model_provider_protocol,
    bound,
    levelRows,
    levelsOwned,
    offersAiCredits,
    onAffectedSessions,
    onSaveEnv,
    onSaved,
    protocol,
    provider,
    providerUrl,
    t,
  ])

  const availableFolders = useMemo(() => {
    const existingKeys = new Set(
      workspaces.map((ws) => normalizeWorkspaceCompareKey(ws.workspace))
    )
    return knownFolders.filter(
      (folder) => !existingKeys.has(normalizeWorkspaceCompareKey(folder.path))
    )
  }, [knownFolders, workspaces])

  const addWorkspaceOverride = (rawPath: string) => {
    const trimmed = rawPath.trim()
    const key = normalizeWorkspaceCompareKey(trimmed)
    if (!key) return
    if (
      workspaces.some(
        (ws) => normalizeWorkspaceCompareKey(ws.workspace) === key
      )
    ) {
      return
    }
    markWorkspacesDirty()
    setWorkspaces((prev) => [
      ...prev,
      {
        workspace: trimmed,
        allow: [],
        ask: [],
        deny: [],
      },
    ])
    setNewWorkspaceInput("")
  }

  // The bound provider's models, asked the way `agy acp` sends its key.
  const providerModels = useProviderModels(providerModelsInput)

  const busy = saving || savingForm
  const markDirty = () => {
    dirty.current = true
  }

  return (
    <AgentPanelGroup
      title={t("configManagement")}
      description={t("antigravity.configDescription")}
    >
      <AgentPanelCard>
        {/* Offered once there is a provider to pick (or one is bound). */}
        {providers.length > 0 || agent.model_provider_id != null ? (
          <div className="space-y-1">
            <label
              className="text-2xs text-muted-foreground"
              htmlFor="antigravity-model-source"
            >
              {t("antigravity.sourceLabel")}
            </label>
            <Select
              disabled={busy}
              onValueChange={(value) => {
                if (value !== "google" && value !== "model_provider") return
                markDirty()
                setSource(value)
              }}
              value={source}
            >
              <SelectTrigger
                className="h-7 text-xs"
                id="antigravity-model-source"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent align="start">
                <SelectItem value="google">
                  {t("antigravity.sourceGoogle")}
                </SelectItem>
                <SelectItem value="model_provider">
                  {t("authModeModelProvider")}
                </SelectItem>
              </SelectContent>
            </Select>
          </div>
        ) : null}

        {bound ? (
          <div className="space-y-1">
            <label
              className="text-2xs text-muted-foreground"
              htmlFor="antigravity-model-provider"
            >
              {t("selectModelProvider")}
            </label>
            {providers.length > 0 ? (
              <Select
                disabled={busy}
                onValueChange={(value) => {
                  markDirty()
                  setProviderId(Number(value))
                }}
                value={provider ? String(provider.id) : ""}
              >
                <SelectTrigger
                  className="h-7 text-xs"
                  id="antigravity-model-provider"
                >
                  <SelectValue placeholder={t("selectModelProvider")} />
                </SelectTrigger>
                <SelectContent align="start">
                  {providers.map((p) => (
                    <SelectItem key={p.id} value={String(p.id)}>
                      {p.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            ) : (
              <p className="text-2xs text-muted-foreground">
                {t("noModelProviderAvailable")}
              </p>
            )}
            {provider && protocols.length > 1 ? (
              <div className="space-y-1 pt-1">
                <label
                  className="text-2xs text-muted-foreground"
                  htmlFor="antigravity-provider-protocol"
                >
                  {tProviders("protocol")}
                </label>
                <Select
                  disabled={busy}
                  onValueChange={(value) => {
                    markDirty()
                    setProtocolChoice(value as ProviderProtocol)
                  }}
                  value={protocol ?? ""}
                >
                  <SelectTrigger
                    className="h-7 text-xs"
                    id="antigravity-provider-protocol"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent align="start">
                    {protocols.map((p) => (
                      <SelectItem key={p} value={p}>
                        {tProviders(`protocols.${p}`)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            ) : null}
            {provider ? (
              <p className="truncate font-mono text-2xs text-muted-foreground">
                {providerUrl}
              </p>
            ) : null}
            <p className="text-2xs text-muted-foreground">
              {t("antigravity.providerHint")}
            </p>
            {protocol === "gemini" ? (
              <p className="text-2xs text-amber-600 dark:text-amber-400">
                {t("antigravity.geminiFormatHint")}
              </p>
            ) : null}
          </div>
        ) : (
          <>
            <div className="space-y-1">
              <label
                className="text-2xs text-muted-foreground"
                htmlFor="antigravity-auth-method"
              >
                {t("antigravity.methodLabel")}
              </label>
              <Select
                onValueChange={(value) => {
                  if (!isAuthMethod(value)) return
                  markDirty()
                  setMethod(value)
                }}
                value={method}
              >
                <SelectTrigger
                  className="h-7 text-xs"
                  id="antigravity-auth-method"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {AUTH_METHODS.map((value) => (
                    <SelectItem key={value} value={value}>
                      {t(`antigravity.methods.${value}`)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <p className="text-2xs text-muted-foreground">
                {t(`antigravity.methodHints.${method}`)}
              </p>
            </div>

            {method === "gemini-api-key" ? (
              <div className="space-y-1">
                <label
                  className="text-2xs text-muted-foreground"
                  htmlFor="antigravity-gemini-key"
                >
                  {t("antigravity.geminiApiKeyLabel")}
                </label>
                <div className="flex items-center gap-1.5">
                  <Input
                    className="h-7 flex-1 text-xs"
                    id="antigravity-gemini-key"
                    onChange={(e) => {
                      markDirty()
                      setGeminiApiKey(e.target.value)
                    }}
                    placeholder="AIza..."
                    type={showKey ? "text" : "password"}
                    value={geminiApiKey}
                  />
                  <Button
                    className="h-7 w-7 shrink-0"
                    onClick={() => setShowKey((v) => !v)}
                    size="icon"
                    title={
                      showKey
                        ? t("actions.hideApiKey")
                        : t("actions.showApiKey")
                    }
                    type="button"
                    variant="ghost"
                  >
                    {showKey ? (
                      <EyeOff className="h-3.5 w-3.5" />
                    ) : (
                      <Eye className="h-3.5 w-3.5" />
                    )}
                  </Button>
                </div>
              </div>
            ) : null}

            {method === "agent-platform" ? (
              <div className="space-y-1">
                <label
                  className="text-2xs text-muted-foreground"
                  htmlFor="antigravity-google-key"
                >
                  {t("antigravity.googleApiKeyLabel")}
                </label>
                <div className="flex items-center gap-1.5">
                  <Input
                    className="h-7 flex-1 text-xs"
                    id="antigravity-google-key"
                    onChange={(e) => {
                      markDirty()
                      setGoogleApiKey(e.target.value)
                    }}
                    placeholder="AIza..."
                    type={showKey ? "text" : "password"}
                    value={googleApiKey}
                  />
                  <Button
                    className="h-7 w-7 shrink-0"
                    onClick={() => setShowKey((v) => !v)}
                    size="icon"
                    title={
                      showKey
                        ? t("actions.hideApiKey")
                        : t("actions.showApiKey")
                    }
                    type="button"
                    variant="ghost"
                  >
                    {showKey ? (
                      <EyeOff className="h-3.5 w-3.5" />
                    ) : (
                      <Eye className="h-3.5 w-3.5" />
                    )}
                  </Button>
                </div>
                <p className="text-2xs text-muted-foreground">
                  {t("antigravity.googleApiKeyHint")}
                </p>
              </div>
            ) : null}

            {method === "agent-platform" && !googleApiKey.trim() ? (
              <div className="grid grid-cols-2 gap-2">
                <div className="space-y-1">
                  <label
                    className="text-2xs text-muted-foreground"
                    htmlFor="antigravity-gcp-project"
                  >
                    {t("antigravity.gcpProjectLabel")}
                  </label>
                  <Input
                    className="h-7 text-xs"
                    id="antigravity-gcp-project"
                    onChange={(e) => {
                      markDirty()
                      setGcpProject(e.target.value)
                    }}
                    placeholder="my-project"
                    value={gcpProject}
                  />
                </div>
                <div className="space-y-1">
                  <label
                    className="text-2xs text-muted-foreground"
                    htmlFor="antigravity-gcp-location"
                  >
                    {t("antigravity.gcpLocationLabel")}
                  </label>
                  <Input
                    className="h-7 text-xs"
                    id="antigravity-gcp-location"
                    onChange={(e) => {
                      markDirty()
                      setGcpLocation(e.target.value)
                    }}
                    placeholder="global"
                    value={gcpLocation}
                  />
                </div>
              </div>
            ) : null}

            {incomplete ? (
              <p className="text-2xs text-amber-600 dark:text-amber-400">
                {t(`antigravity.${incomplete}`)}
              </p>
            ) : null}

            {/* Only for Google sign-in, the one method with a browser step and
            a stored credential. The API-key methods read theirs from the
            environment. `disabled` rather than hidden while the stored row is
            not saved yet: the section explains the headless problem, which is
            exactly what a user who cannot complete the flow needs to read. */}
            {method === "oauth-personal" ? (
              <HeadlessSignIn
                disabled={busy || persistedIncomplete !== null}
                method={method}
                needsSave={persistedIncomplete !== null && incomplete === null}
              />
            ) : null}

            {offersAiCredits ? (
              <label className="flex cursor-pointer items-start justify-between gap-2 border-t pt-3">
                <span className="min-w-0">
                  <span className="block text-xs font-medium">
                    {t("antigravity.aiCreditsLabel")}
                  </span>
                  <span className="mt-0.5 block text-2xs text-muted-foreground">
                    {t("antigravity.aiCreditsHint")}
                  </span>
                </span>
                <Switch
                  aria-label={t("antigravity.aiCreditsLabel")}
                  checked={aiCredits}
                  disabled={busy}
                  onCheckedChange={(checked) => {
                    markDirty()
                    setAiCredits(checked)
                  }}
                />
              </label>
            ) : null}

            {/* Not gated on `persistedIncomplete`, unlike the sign-in beside it:
            discarding a credential needs nothing saved first. */}
            {method === "oauth-personal" ? <SignOut disabled={busy} /> : null}
          </>
        )}

        {agent.config_file_path ? (
          <div className="space-y-1">
            <p className="text-2xs text-muted-foreground">
              {t("antigravity.settingsFileHint")}
            </p>
            <code className="block overflow-x-auto rounded bg-muted px-2 py-1 font-mono text-3xs whitespace-nowrap text-muted-foreground">
              {agent.config_file_path}
            </code>
          </div>
        ) : null}
      </AgentPanelCard>

      {bound && provider ? (
        <AgentPanelCard
          description={t("antigravity.levels.description")}
          title={t("antigravity.levels.title")}
        >
          <AntigravityModelLevelsEditor
            disabled={busy}
            onChange={(rows) => {
              markDirty()
              setLevelEdits({
                providerId: provider.id,
                rows,
                owned: true,
              })
            }}
            rows={levelRows}
            state={providerModels}
          />
        </AgentPanelCard>
      ) : null}

      {/* Antigravity 原生全局配置（`settings.json` 与启动开关，需重启运行中的会话） */}
      <AgentPanelCard
        description={t("antigravity.nativePermissionsHint")}
        icon={ShieldCheck}
        title={t("antigravity.permissionsTitle")}
      >
        <div className="space-y-1">
          <label
            className="text-2xs text-muted-foreground"
            htmlFor="antigravity-tool-permission"
          >
            {t("antigravity.toolPermissionLabel")}
          </label>
          <Select
            disabled={busy}
            onValueChange={(value) => {
              toolPermissionDirty.current = true
              setToolPermission(
                value === AGY_TOOL_PERMISSION_UNSET ? "" : value
              )
            }}
            value={toolPermission || AGY_TOOL_PERMISSION_UNSET}
          >
            <SelectTrigger
              aria-label={t("antigravity.toolPermissionLabel")}
              className="h-7 text-xs"
              id="antigravity-tool-permission"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent align="start">
              <SelectItem value={AGY_TOOL_PERMISSION_UNSET}>
                {t("antigravity.toolPermissionUnset")}
              </SelectItem>
              <SelectItem value="request-review">
                {t("antigravity.toolPermissionRequestReview")}
              </SelectItem>
              <SelectItem value="proceed-in-sandbox">
                {t("antigravity.toolPermissionProceedInSandbox")}
              </SelectItem>
            </SelectContent>
          </Select>
          <p className="text-2xs text-muted-foreground">
            {t("antigravity.toolPermissionHint")}
          </p>
        </div>

        <label className="flex cursor-pointer items-start justify-between gap-2 border-t pt-3">
          <span className="min-w-0">
            <span className="block text-xs font-medium">
              {t("antigravity.sandboxLabel")}
            </span>
            <span className="mt-0.5 block text-2xs text-muted-foreground">
              {t("antigravity.sandboxHint")}
            </span>
          </span>
          <Switch
            aria-label={t("antigravity.sandboxLabel")}
            checked={sandbox}
            disabled={busy}
            onCheckedChange={(checked) => {
              markDirty()
              setSandbox(checked)
            }}
          />
        </label>

        <label className="flex cursor-pointer items-start justify-between gap-2 border-t pt-3">
          <span className="min-w-0">
            <span className="block text-xs font-medium">
              {t("antigravity.allowNonWorkspaceLabel")}
            </span>
            <span className="mt-0.5 block text-2xs text-muted-foreground">
              {t("antigravity.allowNonWorkspaceHint")}
            </span>
          </span>
          <Switch
            aria-label={t("antigravity.allowNonWorkspaceLabel")}
            checked={allowNonWorkspaceAccess}
            disabled={busy}
            onCheckedChange={(checked) => {
              allowNonWorkspaceAccessDirty.current = true
              setAllowNonWorkspaceAccess(checked)
            }}
          />
        </label>

        <div className="space-y-3 border-t pt-3">
          <div className="space-y-0.5">
            <p className="text-xs font-medium">{t("antigravity.rulesTitle")}</p>
            <p className="text-2xs text-muted-foreground">
              {t("antigravity.rulesHint")}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-2xs text-muted-foreground">
              {t("antigravity.presetsLabel")}
            </span>
            <Button
              className="h-6 px-2 text-3xs"
              disabled={busy}
              onClick={() => {
                allowRulesDirty.current = true
                setAllowRules((prev) =>
                  appendUniqueRules(prev, ["mcp(codeg-mcp/*)"])
                )
              }}
              size="sm"
              type="button"
              variant="outline"
            >
              {t("antigravity.presetCodegMcp")}
            </Button>
            <Button
              className="h-6 px-2 text-3xs"
              disabled={busy}
              onClick={() => {
                allowRulesDirty.current = true
                setAllowRules((prev) =>
                  appendUniqueRules(prev, PRESET_SAFE_DEV_RULES)
                )
              }}
              size="sm"
              type="button"
              variant="outline"
            >
              {t("antigravity.presetSafeDev")}
            </Button>
            <Button
              className="h-6 px-2 text-3xs"
              disabled={busy}
              onClick={() => {
                askRulesDirty.current = true
                denyRulesDirty.current = true
                setAskRules((prev) =>
                  appendUniqueRules(prev, ["command(git push)"])
                )
                setDenyRules((prev) =>
                  appendUniqueRules(prev, ["command(rm -rf)"])
                )
              }}
              size="sm"
              type="button"
              variant="outline"
            >
              {t("antigravity.presetGuardDestructive")}
            </Button>
          </div>

          <div className="space-y-1.5">
            <p className="text-2xs font-medium text-muted-foreground">
              {t("antigravity.allowRulesLabel")}
            </p>
            <RuleListEditor
              addLabel={t("antigravity.addAllowRule")}
              disabled={busy}
              onChange={(next) => {
                allowRulesDirty.current = true
                setAllowRules(next)
              }}
              placeholder={t("antigravity.allowRulesPlaceholder")}
              removeLabel={t("antigravity.removeRuleAria")}
              rules={allowRules}
              tone="allow"
            />
          </div>

          <div className="space-y-1.5">
            <p className="text-2xs font-medium text-muted-foreground">
              {t("antigravity.askRulesLabel")}
            </p>
            <RuleListEditor
              addLabel={t("antigravity.addAskRule")}
              disabled={busy}
              onChange={(next) => {
                askRulesDirty.current = true
                setAskRules(next)
              }}
              placeholder={t("antigravity.askRulesPlaceholder")}
              removeLabel={t("antigravity.removeRuleAria")}
              rules={askRules}
              tone="ask"
            />
          </div>

          <div className="space-y-1.5">
            <p className="text-2xs font-medium text-muted-foreground">
              {t("antigravity.denyRulesLabel")}
            </p>
            <RuleListEditor
              addLabel={t("antigravity.addDenyRule")}
              disabled={busy}
              onChange={(next) => {
                denyRulesDirty.current = true
                setDenyRules(next)
              }}
              placeholder={t("antigravity.denyRulesPlaceholder")}
              removeLabel={t("antigravity.removeRuleAria")}
              rules={denyRules}
              tone="deny"
            />
          </div>
        </div>

        {/* 权限模式（Turbo 开关）：映射为 `agy acp --dangerously-skip-permissions` */}
        <div className="space-y-1 border-t pt-3">
          <label
            className="text-2xs text-muted-foreground"
            htmlFor="antigravity-permission-mode"
          >
            {t("antigravity.permissionModeLabel")}
          </label>
          <Select
            disabled={busy}
            onValueChange={(value) => {
              if (value !== "default" && value !== "turbo") return
              markDirty()
              setPermissionMode(value)
            }}
            value={permissionMode}
          >
            <SelectTrigger
              aria-label={t("antigravity.permissionModeLabel")}
              className="h-7 text-xs"
              id="antigravity-permission-mode"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent align="start">
              <SelectItem value="default">
                {t("antigravity.permissionModeDefault")}
              </SelectItem>
              <SelectItem value="turbo">
                {t("antigravity.permissionModeTurbo")}
              </SelectItem>
            </SelectContent>
          </Select>
          <p className="text-2xs text-muted-foreground">
            {permissionMode === "turbo"
              ? t("antigravity.permissionModeTurboHint")
              : t("antigravity.permissionModeDefaultHint")}
          </p>
        </div>
      </AgentPanelCard>

      {/* Codeg 运行时权限（实时生效、零仓库文件污染） */}
      <AgentPanelCard
        description={t("antigravity.runtimePermissionsHint")}
        icon={ShieldAlert}
        title={t("antigravity.runtimePermissionsTitle")}
      >
        {policyLoadError !== null ? (
          <div
            className="space-y-2 rounded-md border border-destructive/40 bg-destructive/5 p-2.5"
            role="alert"
          >
            <p className="text-xs text-destructive">
              {t("antigravity.policyLoadFailed", { error: policyLoadError })}
            </p>
            <div className="flex flex-wrap gap-1.5">
              <Button
                className="h-7 px-2 text-xs"
                disabled={busy || policyRecovering}
                onClick={() => void retryPolicyLoad()}
                size="sm"
                type="button"
                variant="outline"
              >
                {t("antigravity.policyRetry")}
              </Button>
              <Button
                className="h-7 px-2 text-xs"
                disabled={busy || policyRecovering}
                onClick={() => setPolicyResetOpen(true)}
                size="sm"
                type="button"
                variant="destructive"
              >
                {t("antigravity.policyReset")}
              </Button>
            </div>
          </div>
        ) : (
          <>
            <label className="flex cursor-pointer items-start justify-between gap-2">
              <span className="min-w-0">
                <span className="block text-xs font-medium">
                  {t("antigravity.highRiskGuardLabel")}
                </span>
                <span className="mt-0.5 block text-2xs text-muted-foreground">
                  {t("antigravity.highRiskGuardHint")}
                </span>
              </span>
              <Switch
                aria-label={t("antigravity.highRiskGuardLabel")}
                checked={highRiskGuard}
                disabled={busy || policyLoading}
                onCheckedChange={(checked) => {
                  markHighRiskGuardDirty()
                  setHighRiskGuard(checked)
                }}
              />
            </label>

            <div className="space-y-2 border-t pt-3">
              <div className="space-y-0.5">
                <p className="text-xs font-medium">
                  {t("antigravity.workspaceOverridesTitle")}
                </p>
                <p className="text-2xs text-muted-foreground">
                  {t("antigravity.workspaceOverridesHint")}
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                {availableFolders.length > 0 ? (
                  <Select
                    disabled={busy || policyLoading}
                    onValueChange={(value) => addWorkspaceOverride(value)}
                    value=""
                  >
                    <SelectTrigger
                      aria-label={t("antigravity.pickWorkspacePlaceholder")}
                      className="h-7 min-w-44 flex-1 text-xs"
                    >
                      <SelectValue
                        placeholder={t("antigravity.pickWorkspacePlaceholder")}
                      />
                    </SelectTrigger>
                    <SelectContent align="start">
                      {availableFolders.map((folder) => (
                        <SelectItem key={folder.path} value={folder.path}>
                          {folder.name} ({folder.path})
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                ) : null}
                <div className="flex min-w-52 flex-1 items-center gap-1.5">
                  <Input
                    aria-label={t("antigravity.customWorkspacePlaceholder")}
                    className="h-7 flex-1 font-mono text-xs"
                    disabled={busy || policyLoading}
                    onChange={(e) => setNewWorkspaceInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault()
                        addWorkspaceOverride(newWorkspaceInput)
                      }
                    }}
                    placeholder={t("antigravity.customWorkspacePlaceholder")}
                    value={newWorkspaceInput}
                  />
                  <Button
                    className="h-7 gap-1 px-2 text-xs"
                    disabled={
                      busy || policyLoading || !newWorkspaceInput.trim()
                    }
                    onClick={() => addWorkspaceOverride(newWorkspaceInput)}
                    size="sm"
                    type="button"
                    variant="outline"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    {t("antigravity.addWorkspaceOverride")}
                  </Button>
                </div>
              </div>

              {workspaces.length === 0 ? (
                <p className="text-2xs text-muted-foreground">
                  {t("antigravity.workspaceOverridesEmpty")}
                </p>
              ) : (
                <div className="space-y-3">
                  {workspaces.map((ws, wsIndex) => (
                    <div
                      className="space-y-2.5 rounded-lg border border-border/70 bg-muted/20 p-2.5"
                      key={
                        normalizeWorkspaceCompareKey(ws.workspace) || wsIndex
                      }
                    >
                      <div className="flex items-center justify-between gap-2">
                        <code className="min-w-0 flex-1 truncate font-mono text-xs text-foreground">
                          {ws.workspace}
                        </code>
                        <Button
                          aria-label={t("antigravity.removeWorkspaceAria")}
                          className="h-6 w-6 shrink-0 text-muted-foreground hover:text-destructive"
                          disabled={busy}
                          onClick={() => {
                            markWorkspacesDirty()
                            setWorkspaces((prev) =>
                              prev.filter((_, idx) => idx !== wsIndex)
                            )
                          }}
                          size="icon"
                          type="button"
                          variant="ghost"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </Button>
                      </div>

                      <div className="space-y-1.5">
                        <p className="text-2xs font-medium text-muted-foreground">
                          {t("antigravity.allowRulesLabel")}
                        </p>
                        <RuleListEditor
                          addLabel={t("antigravity.addAllowRule")}
                          disabled={busy}
                          onChange={(next) => {
                            markWorkspacesDirty()
                            setWorkspaces((prev) =>
                              prev.map((item, idx) =>
                                idx === wsIndex
                                  ? { ...item, allow: next }
                                  : item
                              )
                            )
                          }}
                          placeholder={t("antigravity.allowRulesPlaceholder")}
                          removeLabel={t("antigravity.removeRuleAria")}
                          rules={ws.allow}
                          tone="allow"
                        />
                      </div>

                      <div className="space-y-1.5">
                        <p className="text-2xs font-medium text-muted-foreground">
                          {t("antigravity.askRulesLabel")}
                        </p>
                        <RuleListEditor
                          addLabel={t("antigravity.addAskRule")}
                          disabled={busy}
                          onChange={(next) => {
                            markWorkspacesDirty()
                            setWorkspaces((prev) =>
                              prev.map((item, idx) =>
                                idx === wsIndex ? { ...item, ask: next } : item
                              )
                            )
                          }}
                          placeholder={t("antigravity.askRulesPlaceholder")}
                          removeLabel={t("antigravity.removeRuleAria")}
                          rules={ws.ask}
                          tone="ask"
                        />
                      </div>

                      <div className="space-y-1.5">
                        <p className="text-2xs font-medium text-muted-foreground">
                          {t("antigravity.denyRulesLabel")}
                        </p>
                        <RuleListEditor
                          addLabel={t("antigravity.addDenyRule")}
                          disabled={busy}
                          onChange={(next) => {
                            markWorkspacesDirty()
                            setWorkspaces((prev) =>
                              prev.map((item, idx) =>
                                idx === wsIndex ? { ...item, deny: next } : item
                              )
                            )
                          }}
                          placeholder={t("antigravity.denyRulesPlaceholder")}
                          removeLabel={t("antigravity.removeRuleAria")}
                          rules={ws.deny}
                          tone="deny"
                        />
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </>
        )}
      </AgentPanelCard>

      <AlertDialog onOpenChange={setPolicyResetOpen} open={policyResetOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t("antigravity.policyResetConfirmTitle")}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t("antigravity.policyResetConfirmBody")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>
              {t("antigravity.policyResetCancel")}
            </AlertDialogCancel>
            <AlertDialogAction onClick={() => void resetStoredPolicy()}>
              {t("antigravity.policyResetConfirmAction")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AgentPanelCard
        title={t("antigravity.telemetryTitle")}
        description={t("antigravity.telemetryHint")}
        control={
          <Switch
            aria-label={t("antigravity.telemetryTitle")}
            checked={disableTelemetry}
            disabled={busy}
            onCheckedChange={(checked) => {
              markDirty()
              setDisableTelemetry(checked)
            }}
          />
        }
      />

      <AgentPanelSaveBar>
        <Button
          className="h-7 gap-1.5 px-2.5 text-xs"
          disabled={busy || (bound && (!provider || !protocol))}
          onClick={() => void save()}
          size="sm"
          type="button"
        >
          {busy ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <Save className="h-3.5 w-3.5" />
          )}
          {t("antigravity.save")}
        </Button>
      </AgentPanelSaveBar>
    </AgentPanelGroup>
  )
}
