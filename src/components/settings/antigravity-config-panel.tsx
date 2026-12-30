"use client"

import { useEffect, useMemo, useState, type SetStateAction } from "react"
import { useTranslations } from "next-intl"
import { Loader2, Plus, Save, Trash2 } from "lucide-react"
import { toast } from "sonner"

import { SettingGroup, SettingCard } from "@/components/shared/setting-card"
import { useFormDraft } from "./agents/page/text-drafts"
import type { AgentWrites } from "./agents/page/use-agents"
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
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import {
  acpAntigravityGetPolicy,
  acpAntigravityUpdatePolicy,
  acpUpdateAgentConfig,
  listFolders,
} from "@/lib/api"
import { toErrorMessage } from "@/lib/app-error"
import { cn } from "@/lib/utils"
import type {
  AcpAgentInfo,
  AntigravityCodegPolicy,
  AntigravityCodegPolicyPatch,
  AntigravitySettings,
  AntigravityStructuredConfig,
  AntigravityWorkspacePolicy,
  FolderInfo,
} from "@/lib/types"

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

interface Edited<T> {
  base: T
  next: T
}

/** Only fields the person touched. Clean ones track a refresh, and the
 *  first value of a list survives a tab change for a three-way merge. */
interface PermissionDraft {
  allow?: Edited<string[]>
  ask?: Edited<string[]>
  deny?: Edited<string[]>
  toolPermission?: string
  allowNonWorkspaceAccess?: boolean
  highRiskGuard?: boolean
  workspaces?: Edited<AntigravityWorkspacePolicy[]>
}

function edit<T>(base: T, next: T): Edited<T> | undefined {
  return JSON.stringify(base) === JSON.stringify(next)
    ? undefined
    : { base, next }
}

function nativeChanges(edited: PermissionDraft, latest: AntigravitySettings) {
  const patch: AntigravityStructuredConfig = {}
  const rollback: AntigravityStructuredConfig = {}
  const result = { ...latest }
  for (const [bucket, field, key] of [
    ["allow", "permissions_allow", "permissionsAllow"],
    ["ask", "permissions_ask", "permissionsAsk"],
    ["deny", "permissions_deny", "permissionsDeny"],
  ] as const) {
    const rules = edited[bucket]
    if (!rules) continue
    const merged = mergeRuleBucket(rules.base, latest[field], rules.next)
    if (arraysEqual(merged, latest[field])) continue
    patch[key] = merged
    rollback[key] = latest[field]
    result[field] = merged
  }
  if (
    edited.toolPermission !== undefined &&
    edited.toolPermission !== (latest.tool_permission ?? "")
  ) {
    patch.toolPermission = edited.toolPermission
    rollback.toolPermission = latest.tool_permission ?? ""
    result.tool_permission = edited.toolPermission || null
  }
  if (
    edited.allowNonWorkspaceAccess !== undefined &&
    edited.allowNonWorkspaceAccess !==
      (latest.allow_non_workspace_access ?? false)
  ) {
    patch.allowNonWorkspaceAccess = edited.allowNonWorkspaceAccess
    rollback.allowNonWorkspaceAccess =
      latest.allow_non_workspace_access ?? false
    result.allow_non_workspace_access = edited.allowNonWorkspaceAccess
  }
  return { patch, rollback, result }
}

/** Login, provider binding and launch flags have their own Settings pages.
 *  This editor writes only the native permission keys and Codeg's policy. */
export function AntigravityConfigPanel({
  agent,
  write,
}: {
  agent: AcpAgentInfo
  write: AgentWrites["write"]
}) {
  const t = useTranslations("AcpAgentSettings")
  const native = useMemo(() => antigravitySettingsFromAgent(agent), [agent])
  const draft = useFormDraft<PermissionDraft>(
    agent.agent_type,
    "antigravity-permissions",
    {}
  )
  const edited = draft.value
  const [policy, setPolicy] = useState<AntigravityCodegPolicy | null>(null)
  const [knownFolders, setKnownFolders] = useState<FolderInfo[]>([])
  const [newWorkspaceInput, setNewWorkspaceInput] = useState("")
  const [policyLoadError, setPolicyLoadError] = useState<string | null>(null)
  const [policyRecovering, setPolicyRecovering] = useState(false)
  const [policyResetOpen, setPolicyResetOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const policyLoading = policy === null
  const allowRules = edited.allow?.next ?? native.permissions_allow
  const askRules = edited.ask?.next ?? native.permissions_ask
  const denyRules = edited.deny?.next ?? native.permissions_deny
  const toolPermission = edited.toolPermission ?? native.tool_permission ?? ""
  const allowNonWorkspaceAccess =
    edited.allowNonWorkspaceAccess ?? native.allow_non_workspace_access ?? false
  const highRiskGuard = edited.highRiskGuard ?? policy?.high_risk_guard ?? true
  const workspaces = useMemo(
    () => edited.workspaces?.next ?? policy?.workspaces ?? [],
    [edited, policy]
  )

  const editRules = (bucket: "allow" | "ask" | "deny", next: string[]) =>
    edit(edited[bucket]?.base ?? native[`permissions_${bucket}`], next)
  const setWorkspaces = (
    next: SetStateAction<AntigravityWorkspacePolicy[]>
  ) => {
    draft.change({
      workspaces: edit(
        edited.workspaces?.base ?? workspaces,
        typeof next === "function" ? next(workspaces) : next
      ),
    })
  }

  useEffect(() => {
    let active = true
    void acpAntigravityGetPolicy().then(
      (loaded) => {
        if (active) setPolicy(loaded)
      },
      (error) => {
        if (active) setPolicyLoadError(toErrorMessage(error))
      }
    )
    void listFolders().then(
      (folders) => {
        if (active) setKnownFolders(folders)
      },
      () => {}
    )
    return () => {
      active = false
    }
  }, [])

  async function retryPolicyLoad() {
    setPolicyRecovering(true)
    try {
      setPolicy(await acpAntigravityGetPolicy())
      setPolicyLoadError(null)
    } catch (err) {
      setPolicyLoadError(toErrorMessage(err))
    } finally {
      setPolicyRecovering(false)
    }
  }

  async function resetStoredPolicy() {
    setPolicyRecovering(true)
    try {
      setPolicy(
        await acpAntigravityUpdatePolicy({
          high_risk_guard: true,
          workspaces: [],
          replace: true,
        })
      )
      draft.change({ highRiskGuard: undefined, workspaces: undefined })
      setPolicyLoadError(null)
      toast.success(t("antigravity.policyResetDone"))
    } catch (err) {
      toast.error(t("saves.failed"), { description: toErrorMessage(err) })
    } finally {
      setPolicyRecovering(false)
    }
  }

  const hasPolicyChanges =
    edited.highRiskGuard !== undefined || !!edited.workspaces
  async function save() {
    if (!draft.dirty || busy || (hasPolicyChanges && policyLoading)) return
    setBusy(true)
    try {
      let stored: AntigravitySettings | undefined
      await write(
        agent.agent_type,
        async (current) => {
          // A fresh read before *either* write protects other windows' edits.
          const policyPatch: AntigravityCodegPolicyPatch = {}
          if (edited.highRiskGuard !== undefined)
            policyPatch.high_risk_guard = edited.highRiskGuard
          if (edited.workspaces) {
            const latest = await acpAntigravityGetPolicy()
            policyPatch.workspaces = mergeWorkspacePolicyChanges(
              edited.workspaces.base,
              latest.workspaces,
              edited.workspaces.next
            )
          }
          const { patch, rollback, result } = nativeChanges(
            edited,
            antigravitySettingsFromAgent(current)
          )
          const changed = Object.keys(patch).length > 0
          const affected = changed
            ? await acpUpdateAgentConfig(current.agent_type, {
                antigravity_structured: patch,
              })
            : 0
          if (hasPolicyChanges) {
            try {
              setPolicy(await acpAntigravityUpdatePolicy(policyPatch))
            } catch (error) {
              if (changed) {
                await acpUpdateAgentConfig(current.agent_type, {
                  antigravity_structured: rollback,
                })
              }
              throw error
            }
          }
          stored = result
          return affected
        },
        () => (stored ? { antigravity_settings: stored } : {}),
        false
      )
      if (stored) {
        draft.saved(draft.text)
        toast.success(t("toasts.configSaved"))
      }
    } catch (err) {
      toast.error(t("saves.failed"), { description: toErrorMessage(err) })
    } finally {
      setBusy(false)
    }
  }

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

  return (
    <>
      {/* Antigravity 原生全局配置（`settings.json` 与启动开关，需重启运行中的会话） */}
      <SettingGroup
        description={t("antigravity.nativePermissionsHint")}
        title={t("antigravity.permissionsTitle")}
      >
        <SettingCard>
          <div className="p-3 space-y-3">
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
                  draft.change({
                    toolPermission:
                      value === AGY_TOOL_PERMISSION_UNSET ? "" : value,
                  })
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
                  draft.change({ allowNonWorkspaceAccess: checked })
                }}
              />
            </label>

            <div className="space-y-3 border-t pt-3">
              <div className="space-y-0.5">
                <p className="text-xs font-medium">
                  {t("antigravity.rulesTitle")}
                </p>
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
                    draft.change({
                      allow: editRules(
                        "allow",
                        appendUniqueRules(allowRules, ["mcp(codeg-mcp/*)"])
                      ),
                    })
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
                    draft.change({
                      allow: editRules(
                        "allow",
                        appendUniqueRules(allowRules, PRESET_SAFE_DEV_RULES)
                      ),
                    })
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
                  onClick={() =>
                    draft.change({
                      ask: editRules(
                        "ask",
                        appendUniqueRules(askRules, ["command(git push)"])
                      ),
                      deny: editRules(
                        "deny",
                        appendUniqueRules(denyRules, ["command(rm -rf)"])
                      ),
                    })
                  }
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
                    draft.change({ allow: editRules("allow", next) })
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
                    draft.change({ ask: editRules("ask", next) })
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
                    draft.change({ deny: editRules("deny", next) })
                  }}
                  placeholder={t("antigravity.denyRulesPlaceholder")}
                  removeLabel={t("antigravity.removeRuleAria")}
                  rules={denyRules}
                  tone="deny"
                />
              </div>
            </div>
          </div>
        </SettingCard>
      </SettingGroup>

      {/* Codeg 运行时权限（实时生效、零仓库文件污染） */}
      <SettingGroup
        description={t("antigravity.runtimePermissionsHint")}
        title={t("antigravity.runtimePermissionsTitle")}
      >
        <SettingCard>
          <div className="p-3 space-y-3">
            {policyLoadError !== null ? (
              <div
                className="space-y-2 rounded-md border border-destructive/40 bg-destructive/5 p-2.5"
                role="alert"
              >
                <p className="text-xs text-destructive">
                  {t("antigravity.policyLoadFailed", {
                    error: policyLoadError,
                  })}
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
                      draft.change({ highRiskGuard: checked })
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
                            placeholder={t(
                              "antigravity.pickWorkspacePlaceholder"
                            )}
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
                        placeholder={t(
                          "antigravity.customWorkspacePlaceholder"
                        )}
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
                            normalizeWorkspaceCompareKey(ws.workspace) ||
                            wsIndex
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
                                setWorkspaces((prev) =>
                                  prev.map((item, idx) =>
                                    idx === wsIndex
                                      ? { ...item, allow: next }
                                      : item
                                  )
                                )
                              }}
                              placeholder={t(
                                "antigravity.allowRulesPlaceholder"
                              )}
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
                                setWorkspaces((prev) =>
                                  prev.map((item, idx) =>
                                    idx === wsIndex
                                      ? { ...item, ask: next }
                                      : item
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
                                setWorkspaces((prev) =>
                                  prev.map((item, idx) =>
                                    idx === wsIndex
                                      ? { ...item, deny: next }
                                      : item
                                  )
                                )
                              }}
                              placeholder={t(
                                "antigravity.denyRulesPlaceholder"
                              )}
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
          </div>
        </SettingCard>
      </SettingGroup>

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
      <div className="flex justify-end">
        <Button
          className="h-7 gap-1.5 px-2.5 text-xs"
          disabled={
            busy ||
            !draft.dirty ||
            policyRecovering ||
            (hasPolicyChanges && policyLoading)
          }
          onClick={() => void save()}
          size="sm"
          type="button"
        >
          {busy ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <Save className="h-3.5 w-3.5" />
          )}
          {t("saves.save")}
        </Button>
      </div>
    </>
  )
}
