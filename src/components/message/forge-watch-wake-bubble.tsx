"use client"

import { memo } from "react"
import {
  AlertTriangle,
  Bookmark,
  CircleAlert,
  CircleCheckBig,
  CircleX,
  Clock,
  ExternalLink,
  FileCode2,
  GitBranch,
  GitCommitHorizontal,
  GitMerge,
  GitPullRequest,
  GitPullRequestClosed,
  Info,
  MessageSquare,
  PlayCircle,
} from "lucide-react"
import { useTranslations } from "next-intl"
import { defaultRehypePlugins, defaultRemarkPlugins } from "streamdown"

import { MessageResponse } from "@/components/ai-elements/message"
import { rehypeListDirection } from "@/components/ai-elements/rehype-list-direction"
import { remarkInlineCodeHttpLinks } from "@/components/ai-elements/remark-inline-code-http-links"
import { markdownGfm } from "@/lib/markdown-gfm"
import { remarkTrimCjkAutolinkTail } from "@/components/ai-elements/remark-cjk-autolink-tail"
import { BrowserLink } from "@/components/ui/browser-link"
import type {
  ForgeWatchEventItem,
  ForgeWatchFeedbackEntry,
  ForgeWatchFeedbackKind,
  ForgeWatchJobEntry,
  ParsedForgeWatchUpdate,
  ParsedForgeWatchWakeEnvelope,
} from "@/lib/forge-watch-wake-envelope"
import { cn } from "@/lib/utils"

// Untrusted PR/MR feedback comes from external forge comments: keep GFM + syntax
// highlighting, while stripping `codeg://`, `file://`, and local workspace image
// plugins so untrusted Markdown cannot probe local files or deep links.
const UNTRUSTED_REMARK_PLUGINS = [
  ...Object.values({ ...defaultRemarkPlugins, gfm: markdownGfm }),
  remarkTrimCjkAutolinkTail,
  remarkInlineCodeHttpLinks,
]

const UNTRUSTED_REHYPE_PLUGINS = [
  ...Object.values(defaultRehypePlugins),
  rehypeListDirection,
]

interface ForgeWatchWakeBubbleProps {
  envelope: ParsedForgeWatchWakeEnvelope
}

function ConclusionIcon({
  conclusion,
  className,
}: {
  conclusion: string
  className?: string
}) {
  const normalized = conclusion.toLowerCase()
  if (normalized === "success") {
    return (
      <CircleCheckBig
        className={cn(
          "size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400",
          className
        )}
        aria-hidden="true"
      />
    )
  }
  if (
    normalized === "failure" ||
    normalized === "timed_out" ||
    normalized === "startup_failure"
  ) {
    return (
      <CircleX
        className={cn("size-3.5 shrink-0 text-destructive", className)}
        aria-hidden="true"
      />
    )
  }
  if (normalized === "cancelled" || normalized === "action_required") {
    return (
      <AlertTriangle
        className={cn(
          "size-3.5 shrink-0 text-amber-600 dark:text-amber-400",
          className
        )}
        aria-hidden="true"
      />
    )
  }
  return (
    <Info
      className={cn("size-3.5 shrink-0 text-muted-foreground", className)}
      aria-hidden="true"
    />
  )
}

function FeedbackKindIcon({ kind }: { kind: ForgeWatchFeedbackKind }) {
  switch (kind) {
    case "review_approved":
      return (
        <CircleCheckBig
          className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400"
          aria-hidden="true"
        />
      )
    case "review_changes_requested":
      return (
        <CircleAlert
          className="size-3.5 shrink-0 text-amber-600 dark:text-amber-400"
          aria-hidden="true"
        />
      )
    case "line_comment":
      return (
        <FileCode2
          className="size-3.5 shrink-0 text-muted-foreground"
          aria-hidden="true"
        />
      )
    default:
      return (
        <MessageSquare
          className="size-3.5 shrink-0 text-muted-foreground"
          aria-hidden="true"
        />
      )
  }
}

function FeedbackEntryCard({ entry }: { entry: ForgeWatchFeedbackEntry }) {
  const t = useTranslations("Folder.chat.messageList")
  const kindLabel = (() => {
    switch (entry.kind) {
      case "review_approved":
        return t("forgeWatchFeedbackApproved")
      case "review_changes_requested":
        return t("forgeWatchFeedbackChangesRequested")
      case "review_dismissed":
        return t("forgeWatchFeedbackDismissed")
      case "review":
        return t("forgeWatchFeedbackReview")
      case "line_comment":
        return t("forgeWatchFeedbackLineComment")
      case "comment":
        return t("forgeWatchFeedbackComment")
    }
  })()

  return (
    <div
      data-testid="forge-watch-feedback-card"
      className="rounded-xl border border-foreground/10 bg-background/45 px-3 py-2"
    >
      <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <FeedbackKindIcon kind={entry.kind} />
          <span className="font-medium text-foreground/90">{entry.author}</span>
          {entry.bot ? (
            <span className="rounded-full bg-foreground/10 px-1.5 py-0.5 text-[10px] font-medium leading-none text-muted-foreground">
              bot
            </span>
          ) : null}
          <span>·</span>
          <span>{kindLabel}</span>
          {entry.edited ? (
            <span className="text-[11px] opacity-80">
              ({t("forgeWatchFeedbackEdited")})
            </span>
          ) : null}
          {entry.location ? (
            <span className="max-w-full truncate rounded bg-background/60 px-1.5 py-0.5 font-mono text-[11px] text-foreground/80">
              {entry.location}
            </span>
          ) : null}
        </div>
        {entry.url ? (
          <BrowserLink
            href={entry.url}
            className="inline-flex shrink-0 items-center gap-0.5 rounded p-0.5 text-muted-foreground transition-colors hover:text-foreground"
            title={t("forgeWatchOpenComment")}
            aria-label={t("forgeWatchOpenComment")}
          >
            <ExternalLink className="size-3" aria-hidden="true" />
          </BrowserLink>
        ) : null}
      </div>
      {entry.body.length > 0 ? (
        <div className="mt-1.5 min-w-0 break-words text-xs text-foreground/90">
          <MessageResponse
            className="size-auto text-xs"
            mode="static"
            parseIncompleteMarkdown={false}
            remarkPlugins={UNTRUSTED_REMARK_PLUGINS}
            rehypePlugins={UNTRUSTED_REHYPE_PLUGINS}
          >
            {entry.body}
          </MessageResponse>
        </div>
      ) : null}
    </div>
  )
}

function WorkflowJobList({ jobs }: { jobs: readonly ForgeWatchJobEntry[] }) {
  const t = useTranslations("Folder.chat.messageList")
  if (jobs.length === 0) return null
  return (
    <ul className="mt-1.5 flex flex-col gap-1 rounded-xl border border-foreground/10 bg-background/45 px-2.5 py-2 text-xs">
      {jobs.map((job, idx) => (
        <li
          key={`${job.name}-${idx}`}
          className="flex flex-wrap items-start justify-between gap-2"
        >
          <div className="flex min-w-0 flex-1 items-start gap-1.5">
            <ConclusionIcon conclusion={job.conclusion} className="mt-0.5" />
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-1.5">
                {job.url ? (
                  <BrowserLink
                    href={job.url}
                    className="inline-flex max-w-full min-w-0 items-center gap-1 font-medium text-foreground/90 hover:underline"
                  >
                    <span className="min-w-0 wrap-anywhere">{job.name}</span>
                    <ExternalLink
                      className="size-2.5 shrink-0 opacity-70"
                      aria-hidden="true"
                    />
                  </BrowserLink>
                ) : (
                  <span className="min-w-0 wrap-anywhere font-medium text-foreground/90">
                    {job.name}
                  </span>
                )}
                <span className="text-muted-foreground">
                  · {job.conclusion}
                </span>
              </div>
              {job.failedSteps ? (
                <div className="mt-0.5 min-w-0 wrap-anywhere text-[11px] text-destructive/90">
                  {t("forgeWatchFailedSteps", { steps: job.failedSteps })}
                </div>
              ) : null}
            </div>
          </div>
        </li>
      ))}
    </ul>
  )
}

function EventRow({ event }: { event: ForgeWatchEventItem }) {
  const t = useTranslations("Folder.chat.messageList")

  switch (event.kind) {
    case "pr_merged":
      return (
        <div className="flex items-center gap-1.5 text-sm font-medium text-foreground">
          <GitMerge
            className="size-4 shrink-0 text-violet-600 dark:text-violet-400"
            aria-hidden="true"
          />
          <span>{t("forgeWatchPrMerged")}</span>
        </div>
      )
    case "pr_closed":
      return (
        <div className="flex items-center gap-1.5 text-sm font-medium text-foreground">
          <GitPullRequestClosed
            className="size-4 shrink-0 text-muted-foreground"
            aria-hidden="true"
          />
          <span>{t("forgeWatchPrClosed")}</span>
        </div>
      )
    case "merge_conflict":
      return (
        <div className="flex items-center gap-1.5 text-sm font-medium text-amber-700 dark:text-amber-300">
          <AlertTriangle className="size-4 shrink-0" aria-hidden="true" />
          <span>{t("forgeWatchMergeConflict")}</span>
        </div>
      )
    case "checks_passed":
      return (
        <div className="flex items-center gap-1.5 text-sm font-medium text-foreground">
          <CircleCheckBig
            className="size-4 shrink-0 text-emerald-600 dark:text-emerald-400"
            aria-hidden="true"
          />
          <span className="tabular-nums">
            {t("forgeWatchChecksPassed", {
              passed: event.passed,
              total: event.total,
            })}
          </span>
        </div>
      )
    case "checks_failed":
      return (
        <div className="flex items-start gap-1.5 text-sm">
          <CircleX
            className="mt-0.5 size-4 shrink-0 text-destructive"
            aria-hidden="true"
          />
          <span className="min-w-0 break-words tabular-nums text-foreground">
            {t("forgeWatchChecksFailed", {
              passed: event.passed,
              total: event.total,
              failed: event.failed,
              checks: event.checks,
            })}
          </span>
        </div>
      )
    case "workflow_completed":
      return (
        <div className="min-w-0">
          <div className="flex items-center gap-1.5 text-sm font-medium text-foreground">
            <ConclusionIcon conclusion={event.conclusion} className="size-4" />
            <span className="min-w-0 break-words">
              {t("forgeWatchWorkflowCompleted", {
                name: event.runName,
                conclusion: event.conclusion,
              })}
            </span>
          </div>
          <WorkflowJobList jobs={event.jobs} />
        </div>
      )
    case "watch_timeout":
      return (
        <div className="flex items-center gap-1.5 text-sm text-amber-700 dark:text-amber-300">
          <Clock className="size-4 shrink-0" aria-hidden="true" />
          <span className="tabular-nums">
            {t("forgeWatchTimeout", { hours: event.hours })}
          </span>
        </div>
      )
    case "watch_not_found":
      return (
        <div className="flex items-center gap-1.5 text-sm text-amber-700 dark:text-amber-300">
          <AlertTriangle className="size-4 shrink-0" aria-hidden="true" />
          <span className="tabular-nums">
            {t("forgeWatchNotFound", { count: event.attempts })}
          </span>
        </div>
      )
    case "watch_auth_error":
      return (
        <div className="flex items-start gap-1.5 text-sm text-amber-700 dark:text-amber-300">
          <AlertTriangle
            className="mt-0.5 size-4 shrink-0"
            aria-hidden="true"
          />
          <span className="min-w-0 break-words">{event.message}</span>
        </div>
      )
    case "feedback":
      return (
        <div className="flex flex-col gap-1.5">
          {event.items.map((item, idx) => (
            <FeedbackEntryCard key={`${item.author}-${idx}`} entry={item} />
          ))}
        </div>
      )
    case "note_text":
      return (
        <div className="min-w-0 break-words text-sm">
          <MessageResponse
            className="size-auto text-sm"
            mode="static"
            parseIncompleteMarkdown={false}
            remarkPlugins={UNTRUSTED_REMARK_PLUGINS}
            rehypePlugins={UNTRUSTED_REHYPE_PLUGINS}
          >
            {event.markdown}
          </MessageResponse>
        </div>
      )
  }
}

function SingleWatchUpdateBlock({
  update,
}: {
  update: ParsedForgeWatchUpdate
}) {
  const t = useTranslations("Folder.chat.messageList")
  const TargetIcon =
    update.targetKind === "workflow_run" ? PlayCircle : GitPullRequest

  return (
    <div className="min-w-0">
      <div className="mb-2 flex flex-wrap items-center gap-x-1.5 gap-y-1 border-b border-foreground/10 pb-1.5 text-xs text-muted-foreground">
        <TargetIcon
          className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400"
          aria-hidden="true"
        />
        <span>
          {update.targetKind === "workflow_run"
            ? t("forgeWatchWakeAction")
            : t("forgeWatchWakePr")}
        </span>
        <span>·</span>
        {update.url ? (
          <BrowserLink
            href={update.url}
            className="inline-flex items-center gap-1 font-medium text-foreground hover:underline"
          >
            <span>{update.target}</span>
            <ExternalLink
              className="size-3 shrink-0 opacity-70"
              aria-hidden="true"
            />
          </BrowserLink>
        ) : (
          <span className="font-medium text-foreground">{update.target}</span>
        )}
        {update.branch ? (
          <span className="inline-flex max-w-full min-w-0 items-center gap-1 rounded-full bg-background/55 px-1.5 py-0.5 font-mono text-[11px] text-foreground/80">
            <GitBranch
              className="size-3 shrink-0 opacity-75"
              aria-hidden="true"
            />
            <span className="min-w-0 truncate">{update.branch}</span>
          </span>
        ) : null}
        {update.headSha ? (
          <span className="inline-flex items-center gap-1 rounded-full bg-background/55 px-1.5 py-0.5 font-mono text-[11px] tabular-nums text-foreground/80">
            <GitCommitHorizontal
              className="size-3 shrink-0 opacity-75"
              aria-hidden="true"
            />
            <span>{update.headSha}</span>
          </span>
        ) : null}
      </div>

      <div className="flex flex-col gap-2">
        {update.events.map((event, idx) => (
          <EventRow key={`${event.kind}-${idx}`} event={event} />
        ))}
      </div>

      {update.reminderNote ? (
        <div className="mt-2 flex items-start gap-1.5 border-t border-foreground/10 pt-1.5 text-xs text-muted-foreground">
          <Bookmark
            className="mt-0.5 size-3 shrink-0 opacity-75"
            aria-hidden="true"
          />
          <span className="min-w-0 break-words">
            <span className="font-medium text-foreground/75">
              {t("forgeWatchReminderLabel")}
            </span>{" "}
            {update.reminderNote}
          </span>
        </div>
      ) : null}
    </div>
  )
}

/**
 * Renders an automatic forge-watch wake-up (`[Codeg Watch Update · ...]`) as a
 * structured notification card, hiding prompt-injection XML wrappers and hidden
 * HTML state comments while preserving the underlying wire transcript.
 */
export const ForgeWatchWakeBubble = memo(function ForgeWatchWakeBubble({
  envelope,
}: ForgeWatchWakeBubbleProps) {
  return (
    <div
      data-testid="forge-watch-wake-bubble"
      className="flex min-w-0 flex-col gap-2.5"
    >
      {envelope.updates.map((update, idx) => (
        <div
          key={`${update.target}-${idx}`}
          className={cn(idx > 0 && "border-t border-foreground/10 pt-2.5")}
        >
          <SingleWatchUpdateBlock update={update} />
        </div>
      ))}
    </div>
  )
})
