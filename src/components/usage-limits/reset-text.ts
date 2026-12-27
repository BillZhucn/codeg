import type { useTranslations } from "next-intl"
import type { ResetPhrase } from "@/lib/usage-limits/format"

export function formatResetText(
  phrase: ResetPhrase | null,
  t: ReturnType<typeof useTranslations<"UsageLimits">>
): string | null {
  if (!phrase) return null
  if (phrase.kind === "at") return t("resetAt", { time: phrase.text })
  if (phrase.hours === 0 && phrase.minutes === 0) return t("resetSoon")
  return phrase.hours > 0
    ? t("resetInHours", { hours: phrase.hours, minutes: phrase.minutes })
    : t("resetInMinutes", { minutes: phrase.minutes })
}
