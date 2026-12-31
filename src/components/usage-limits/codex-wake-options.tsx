"use client"

import { useTranslations } from "next-intl"

import { AgentIcon } from "@/components/agent-icon"
import { Input } from "@/components/ui/input"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import { Switch } from "@/components/ui/switch"
import type {
  CodexWakeSettings,
  UsageLimitsSettings,
  UsageReport,
} from "@/lib/types"
import { maskAccount } from "@/lib/usage-limits/format"

const DEFAULT_TIME = "07:00"

export function CodexWakeOptions({
  settings,
  reports,
  save,
}: {
  settings: UsageLimitsSettings
  reports: UsageReport[]
  save: (next: UsageLimitsSettings) => void
}) {
  const t = useTranslations("UsageLimits.wake")
  const rules = settings.codex_wake ?? []
  const codex = reports.filter((report) => report.source === "codex")
  // Keep the off switches reachable even after a login or agent disappears.
  const ids = new Set([
    ...codex.map((report) => report.id),
    ...rules.map((rule) => rule.report_id),
  ])
  if (!ids.size) return null

  const update = (next: CodexWakeSettings) => {
    const others = rules.filter((rule) => rule.report_id !== next.report_id)
    save({
      ...settings,
      codex_wake: next.five_hour || next.weekly ? [...others, next] : others,
    })
  }

  return (
    <section className="space-y-2">
      <div className="flex items-center gap-2 text-[0.8125rem] font-medium">
        <AgentIcon agentType="codex" className="size-4 shrink-0" />
        {t("title")}
      </div>
      <p className="text-xs leading-relaxed text-muted-foreground">
        {t("hint")}
      </p>
      {Array.from(ids, (id) => (
        <AccountWakeOptions
          key={id}
          report={codex.find((report) => report.id === id)}
          paused={
            !settings.enabled || settings.disabled_agents.includes("codex")
          }
          rule={
            rules.find((rule) => rule.report_id === id) ?? {
              report_id: id,
              five_hour: false,
              weekly: false,
              daily_at: DEFAULT_TIME,
            }
          }
          update={update}
        />
      ))}
    </section>
  )
}

function AccountWakeOptions({
  report,
  rule,
  paused,
  update,
}: {
  report?: UsageReport
  rule: CodexWakeSettings
  paused: boolean
  update: (rule: CodexWakeSettings) => void
}) {
  const t = useTranslations("UsageLimits.wake")
  const account =
    [
      report?.account_label ? maskAccount(report.account_label) : null,
      report?.plan_label,
    ]
      .filter(Boolean)
      .join(" · ") || `Codex · ${rule.report_id.slice(-6)}`
  const status = paused ? "paused" : (report?.codex_wake_status ?? "blocked")
  const failure = status === "failed" ? report?.codex_wake_failure : null
  const windows =
    report?.state.kind === "available" ? report.state.windows : null
  const active = !paused && status !== "blocked"
  const hasFive = windows?.some((w) => w.id === "five_hour")
  const hasWeekly = windows?.some((w) => w.id === "weekly")
  const canSchedule = active && hasFive
  const unavailable = (
    <span className="ms-auto text-xs text-muted-foreground">
      {t("unavailable")}
    </span>
  )

  return (
    <div
      role="group"
      aria-label={account}
      className="divide-y divide-border rounded-lg border border-border text-[0.8125rem]"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 px-3 py-2 text-xs text-muted-foreground">
        <span className="min-w-0 break-all">{account}</span>
        <span role="status" className="min-w-0 break-words">
          {t(`status.${status}`)}
          {failure && (
            <span className="block text-destructive">
              {t(`failure.${failure}`)}
            </span>
          )}
        </span>
      </div>
      <div className="space-y-2 px-3 py-2">
        <label className="flex items-center justify-between gap-3">
          <span>{t("fiveHour")}</span>
          {hasFive === false && unavailable}
          <Switch
            aria-label={t("fiveHour")}
            checked={rule.five_hour}
            disabled={!rule.five_hour && !canSchedule}
            onCheckedChange={(five_hour) => update({ ...rule, five_hour })}
          />
        </label>
        {rule.five_hour && (
          <RadioGroup
            aria-label={t("fiveHour")}
            disabled={!canSchedule}
            className="gap-2 pb-1 text-xs"
            value={rule.daily_at === null ? "reset" : "daily"}
            onValueChange={(mode) =>
              update({
                ...rule,
                daily_at: mode === "daily" ? DEFAULT_TIME : null,
              })
            }
          >
            <div className="flex flex-wrap items-center gap-2">
              <label className="flex items-center gap-2">
                <RadioGroupItem value="daily" />
                {t("daily")}
              </label>
              {rule.daily_at !== null && (
                <Input
                  type="time"
                  aria-label={t("daily")}
                  className="h-8 w-32 px-2 text-xs tabular-nums md:text-xs"
                  value={rule.daily_at}
                  disabled={!canSchedule}
                  onChange={(event) => {
                    const daily_at = event.target.value
                    if (/^([01]\d|2[0-3]):[0-5]\d$/.test(daily_at))
                      update({ ...rule, daily_at })
                  }}
                />
              )}
            </div>
            <label className="flex items-center gap-2">
              <RadioGroupItem value="reset" />
              {t("afterReset")}
            </label>
          </RadioGroup>
        )}
      </div>
      <label className="flex items-center justify-between gap-3 px-3 py-2">
        <span>{t("weekly")}</span>
        {hasWeekly === false && unavailable}
        <Switch
          aria-label={t("weekly")}
          checked={rule.weekly}
          disabled={!rule.weekly && !(active && hasWeekly)}
          onCheckedChange={(weekly) => update({ ...rule, weekly })}
        />
      </label>
    </div>
  )
}
