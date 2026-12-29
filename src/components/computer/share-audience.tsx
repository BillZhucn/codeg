import { useTranslations } from "next-intl"
import type { GrantAudience } from "@/lib/computer/types"

/** A shared window might belong to a different conversation or project
 * than the one in focus. Don't describe it as "this conversation". */
export function ShareAudience({
  audience,
  expiresAt,
}: {
  audience?: GrantAudience
  expiresAt?: number
}) {
  const t = useTranslations("ComputerUse.access")
  const label =
    audience?.kind === "session"
      ? t("oneSession")
      : audience?.kind === "project"
        ? t("oneProject", { id: String(audience.id) })
        : t("global")
  return (
    <span className="block text-3xs font-medium text-muted-foreground">
      {label}
      {expiresAt != null && (
        <>
          {" "}
          ·{" "}
          {t("until", {
            time: new Date(expiresAt).toLocaleTimeString(undefined, {
              hour: "2-digit",
              minute: "2-digit",
            }),
          })}
        </>
      )}
    </span>
  )
}
