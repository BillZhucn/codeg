import { useTranslations } from "next-intl"

import { Button } from "@/components/ui/button"
import type { FailedPick } from "./use-composer-settings"

/** Keeps the recovery controls reachable even when the option disappeared. */
export function HeldPickFailure({ failure }: { failure: FailedPick }) {
  const t = useTranslations("Folder.chat.composerNotices")
  return (
    <div className="mb-2 flex flex-wrap items-center gap-2 rounded-lg border px-3 py-2 text-sm">
      <span role="alert" className="min-w-0 flex-1 basis-44 break-words">
        {t("pickFailed", { name: failure.name })}
      </span>
      {failure.retry && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={failure.retry}
        >
          {t("retryPick")}
        </Button>
      )}
      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={failure.keepCurrent}
      >
        {t("keepCurrent")}
      </Button>
    </div>
  )
}
