"use client"

import { useCallback, useMemo, useState } from "react"
import { useTranslations } from "next-intl"
import {
  ArrowUpRightIcon,
  CheckCircle2,
  FileText,
  ListChecks,
  Loader2,
  RefreshCw,
  ShieldCheck,
  Target,
  Workflow,
} from "lucide-react"

import { MessageResponse } from "@/components/ai-elements/message"
import { SubagentSessionDialog } from "@/components/message/subagent-session-dialog"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerTitle,
  SIDE_PANEL_CONTENT_CLASS,
} from "@/components/ui/drawer"
import { useAntigravityTeamworkBoard } from "@/hooks/use-antigravity-teamwork-board"
import { useHistoryBackDismiss } from "@/hooks/use-history-back-dismiss"
import { shortAgentId } from "@/lib/collab-tool"
import type {
  AntigravityTeamworkDocument,
  AntigravityTeamworkMember,
  AntigravityTeamworkRun,
} from "@/lib/types"
import { cn } from "@/lib/utils"

interface TeamworkBoardDrawerProps {
  sessionId: string
  liveHint?: boolean
  open: boolean
  onOpenChange: (open: boolean) => void
}

type TeamworkBoardTab = "overview" | "docs"

export function TeamworkStatusBadge({ status }: { status: string }) {
  const t = useTranslations("Folder.chat.teamworkBoard")
  switch (status) {
    case "working":
      return (
        <Badge
          variant="outline"
          className="h-4.5 gap-1 border-emerald-500/35 bg-emerald-500/10 px-1.5 text-[10px] text-emerald-700 dark:text-emerald-300"
        >
          <span
            aria-hidden="true"
            className="size-1.5 rounded-full bg-emerald-500 motion-safe:animate-pulse"
          />
          {t("status.working")}
        </Badge>
      )
    case "waiting":
      return (
        <Badge
          variant="outline"
          className="h-4.5 gap-1 border-amber-500/35 bg-amber-500/10 px-1.5 text-[10px] text-amber-700 dark:text-amber-300"
        >
          <span
            aria-hidden="true"
            className="size-1.5 rounded-full bg-amber-500"
          />
          {t("status.waiting")}
        </Badge>
      )
    case "completed":
      return (
        <Badge
          variant="outline"
          className="h-4.5 gap-1 border-emerald-500/25 bg-emerald-500/5 px-1.5 text-[10px] text-emerald-700 dark:text-emerald-300"
        >
          <CheckCircle2 aria-hidden="true" className="size-2.5" />
          {t("status.completed")}
        </Badge>
      )
    case "failed":
      return (
        <Badge
          variant="outline"
          className="h-4.5 border-destructive/40 bg-destructive/10 px-1.5 text-[10px] text-destructive"
        >
          {t("status.failed")}
        </Badge>
      )
    case "killed":
      return (
        <Badge
          variant="outline"
          className="h-4.5 border-border/70 px-1.5 text-[10px] text-muted-foreground line-through"
        >
          {t("status.killed")}
        </Badge>
      )
    default:
      return (
        <Badge
          variant="outline"
          className="h-4.5 border-border/70 px-1.5 text-[10px] text-muted-foreground"
        >
          {t("status.idle")}
        </Badge>
      )
  }
}

export function TeamworkPhaseBadge({ phase }: { phase: string }) {
  const t = useTranslations("Folder.chat.teamworkBoard")
  switch (phase) {
    case "interview":
      return (
        <Badge
          variant="outline"
          className="h-4.5 border-blue-500/35 bg-blue-500/10 px-1.5 text-[10px] text-blue-700 dark:text-blue-300"
        >
          {t("phase.interview")}
        </Badge>
      )
    case "running":
      return (
        <Badge
          variant="outline"
          className="h-4.5 gap-1 border-emerald-500/35 bg-emerald-500/10 px-1.5 text-[10px] text-emerald-700 dark:text-emerald-300"
        >
          <span
            aria-hidden="true"
            className="size-1.5 rounded-full bg-emerald-500 motion-safe:animate-pulse"
          />
          {t("phase.running")}
        </Badge>
      )
    case "completed":
      return (
        <Badge variant="secondary" className="h-4.5 px-1.5 text-[10px]">
          {t("phase.completed")}
        </Badge>
      )
    default:
      return (
        <Badge
          variant="outline"
          className="h-4.5 border-border/70 px-1.5 text-[10px] text-muted-foreground"
        >
          {t("phase.idle")}
        </Badge>
      )
  }
}

function tierTranslationKey(
  tier: string
): "tier.sentinel" | "tier.interviewer" | "tier.orchestrator" | "tier.peer" {
  switch (tier) {
    case "sentinel":
      return "tier.sentinel"
    case "interviewer":
      return "tier.interviewer"
    case "orchestrator":
      return "tier.orchestrator"
    default:
      return "tier.peer"
  }
}

function docTranslationKey(
  key: string
):
  | "doc.handoff"
  | "doc.briefing"
  | "doc.spec"
  | "doc.gate"
  | "doc.request"
  | null {
  switch (key) {
    case "handoff":
      return "doc.handoff"
    case "briefing":
      return "doc.briefing"
    case "spec":
      return "doc.spec"
    case "gate":
      return "doc.gate"
    case "request":
      return "doc.request"
    default:
      return null
  }
}

export function TeamworkBoardDrawer({
  sessionId,
  liveHint = false,
  open,
  onOpenChange,
}: TeamworkBoardDrawerProps) {
  const t = useTranslations("Folder.chat.teamworkBoard")
  const [tab, setTab] = useState<TeamworkBoardTab>("overview")
  const [selectedSentinelId, setSelectedSentinelId] = useState<string | null>(
    null
  )
  const [selectedDocKey, setSelectedDocKey] = useState<string | null>(null)
  const [selectedMemberId, setSelectedMemberId] = useState<string | null>(null)

  const handleOpenChange = useCallback(
    (next: boolean) => {
      if (!next) setSelectedMemberId(null)
      onOpenChange(next)
    },
    [onOpenChange]
  )

  useHistoryBackDismiss(open, () => handleOpenChange(false))

  const { board, loading, refreshing, error, refresh } =
    useAntigravityTeamworkBoard({
      sessionId,
      active: open,
      liveHint,
      includeDocs: true,
    })

  const runs = useMemo(() => board?.runs ?? [], [board?.runs])
  const currentRun: AntigravityTeamworkRun | null = useMemo(() => {
    if (runs.length === 0) return null
    if (selectedSentinelId) {
      const matched = runs.find((r) => r.sentinel_id === selectedSentinelId)
      if (matched) return matched
    }
    return runs[0]
  }, [runs, selectedSentinelId])

  const members = useMemo(
    () => currentRun?.members ?? [],
    [currentRun?.members]
  )
  const documents = useMemo(
    () => currentRun?.documents ?? [],
    [currentRun?.documents]
  )

  const activeDoc: AntigravityTeamworkDocument | null = useMemo(() => {
    if (documents.length === 0) return null
    if (selectedDocKey) {
      const matched = documents.find((d) => d.key === selectedDocKey)
      if (matched) return matched
    }
    return documents[0]
  }, [documents, selectedDocKey])

  const selectedMember: AntigravityTeamworkMember | null = useMemo(
    () =>
      selectedMemberId
        ? (members.find((m) => m.conversation_id === selectedMemberId) ?? null)
        : null,
    [members, selectedMemberId]
  )

  const activeCount = useMemo(
    () =>
      members.filter((m) => m.status === "working" || m.status === "waiting")
        .length,
    [members]
  )

  const drawerTitle = currentRun?.title || t("title")
  const activeRun =
    activeCount > 0 ||
    currentRun?.phase === "running" ||
    currentRun?.phase === "interview" ||
    (liveHint && currentRun != null)

  return (
    <Drawer
      open={open}
      onOpenChange={handleOpenChange}
      swipeDirection="right"
      modal={false}
    >
      <DrawerContent
        closeButtonClassName="top-2.5 right-3"
        className={SIDE_PANEL_CONTENT_CLASS}
      >
        <DrawerTitle className="sr-only">{drawerTitle}</DrawerTitle>
        <DrawerDescription className="sr-only">
          {t("memberCount", { count: members.length })}
        </DrawerDescription>

        <header className="flex shrink-0 flex-col gap-2 border-b border-border px-4 py-3 pr-12">
          <div className="flex items-center gap-2">
            <Workflow
              className="size-4 shrink-0 text-primary"
              aria-hidden="true"
            />
            <div className="flex min-w-0 flex-1 flex-col">
              <div className="flex min-w-0 items-center gap-1.5">
                <span className="truncate text-sm font-semibold">
                  {drawerTitle}
                </span>
                {activeRun ? (
                  <span
                    aria-hidden="true"
                    className="size-1.5 shrink-0 rounded-full bg-emerald-500 motion-safe:animate-pulse"
                  />
                ) : null}
              </div>
              {currentRun ? (
                <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                  <TeamworkPhaseBadge phase={currentRun.phase} />
                  {currentRun.verdict ? (
                    <Badge
                      variant="outline"
                      className="h-4.5 gap-1 px-1.5 text-[10px]"
                    >
                      <ShieldCheck aria-hidden="true" className="size-2.5" />
                      {currentRun.verdict}
                    </Badge>
                  ) : null}
                  <span className="tabular-nums">
                    {activeCount > 0
                      ? t("activeSummary", {
                          active: activeCount,
                          total: members.length,
                        })
                      : t("memberCount", { count: members.length })}
                  </span>
                </div>
              ) : null}
            </div>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label={t("refresh")}
              title={t("refresh")}
              onClick={() => void refresh()}
              disabled={refreshing || loading}
            >
              <RefreshCw
                aria-hidden="true"
                className={cn("size-3.5", refreshing && "animate-spin")}
              />
            </Button>
          </div>

          {runs.length > 1 ? (
            <div className="flex flex-wrap items-center gap-1">
              {runs.map((run, idx) => {
                const isSelected = run.sentinel_id === currentRun?.sentinel_id
                const runNumber = runs.length - idx
                return (
                  <Button
                    key={run.sentinel_id}
                    type="button"
                    size="xs"
                    variant={isSelected ? "secondary" : "ghost"}
                    onClick={() => setSelectedSentinelId(run.sentinel_id)}
                    className="max-w-48 gap-1 truncate"
                  >
                    <span className="shrink-0 font-mono tabular-nums">
                      #{runNumber}
                    </span>
                    <span className="truncate">
                      {run.title || `#${shortAgentId(run.sentinel_id)}`}
                    </span>
                  </Button>
                )
              })}
            </div>
          ) : null}

          <div
            role="tablist"
            aria-label={drawerTitle}
            className="flex items-center gap-1"
          >
            <Button
              type="button"
              role="tab"
              aria-selected={tab === "overview"}
              variant={tab === "overview" ? "secondary" : "ghost"}
              size="xs"
              onClick={() => setTab("overview")}
              className="gap-1.5"
            >
              <ListChecks className="size-3.5" aria-hidden="true" />
              {t("tabs.overview")}
              {members.length > 0 ? (
                <span className="text-muted-foreground tabular-nums">
                  ({members.length})
                </span>
              ) : null}
            </Button>
            <Button
              type="button"
              role="tab"
              aria-selected={tab === "docs"}
              variant={tab === "docs" ? "secondary" : "ghost"}
              size="xs"
              onClick={() => setTab("docs")}
              className="gap-1.5"
            >
              <FileText className="size-3.5" aria-hidden="true" />
              {t("tabs.docs")}
              {documents.length > 0 ? (
                <span className="text-muted-foreground tabular-nums">
                  ({documents.length})
                </span>
              ) : null}
            </Button>
          </div>
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3 [overflow-anchor:none]">
          {loading && !board ? (
            <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
              <Loader2 className="me-2 size-3.5 animate-spin" />
              {t("loading")}
            </div>
          ) : error && !board ? (
            <div className="space-y-2 py-6 text-center">
              <p className="text-xs text-destructive" role="alert">
                {t("error")}
              </p>
              <p className="text-2xs text-muted-foreground">{error}</p>
            </div>
          ) : !currentRun ? (
            <p className="py-8 text-center text-xs text-muted-foreground">
              {t("emptyBoard")}
            </p>
          ) : tab === "overview" ? (
            <div className="space-y-4">
              {currentRun.mission ||
              currentRun.route ||
              currentRun.delivered_files.length > 0 ? (
                <section className="rounded-lg border border-border/80 bg-muted/30 p-3">
                  <div className="flex flex-wrap items-center gap-1.5 text-2xs font-medium text-muted-foreground">
                    <Target className="size-3.5" aria-hidden="true" />
                    <span>{t("missionTitle")}</span>
                    {currentRun.route ? (
                      <Badge
                        variant="outline"
                        className="ms-auto h-4.5 max-w-52 truncate px-1.5 font-mono text-[10px]"
                        title={currentRun.route}
                      >
                        {currentRun.route}
                      </Badge>
                    ) : null}
                  </div>
                  {currentRun.mission ? (
                    <p dir="auto" className="mt-1.5 text-xs text-foreground/90">
                      {currentRun.mission}
                    </p>
                  ) : null}
                  {currentRun.delivered_files.length > 0 ? (
                    <div className="mt-2.5 border-t border-border/60 pt-2">
                      <p className="text-2xs font-medium text-muted-foreground">
                        {t("deliverablesTitle")}
                      </p>
                      <ul className="mt-1 space-y-1">
                        {currentRun.delivered_files.map((item, idx) => (
                          <li
                            key={`deliv-${idx}`}
                            dir="auto"
                            className="prose prose-sm dark:prose-invert max-w-none text-2xs [&>*]:my-0"
                          >
                            <MessageResponse>{item}</MessageResponse>
                          </li>
                        ))}
                      </ul>
                    </div>
                  ) : null}
                </section>
              ) : null}

              <section className="space-y-1.5">
                <h4 className="text-2xs font-medium text-muted-foreground">
                  {t("rosterTitle")}
                </h4>
                {members.length === 0 ? (
                  <p className="text-xs text-muted-foreground">
                    {t("emptyBoard")}
                  </p>
                ) : (
                  <div className="space-y-1.5">
                    {members.map((member) => {
                      const canOpen = Boolean(
                        member.conversation_id &&
                        member.conversation_id !== sessionId
                      )
                      const cardInner = (
                        <div className="flex min-w-0 flex-1 flex-col gap-1">
                          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                            <span
                              dir="auto"
                              className={cn(
                                "truncate text-xs font-semibold text-foreground",
                                canOpen &&
                                  "transition-colors group-hover/member:text-primary"
                              )}
                            >
                              {member.role}
                            </span>
                            <TeamworkStatusBadge status={member.status} />
                            <Badge
                              variant="secondary"
                              className="h-4.5 px-1.5 text-[10px]"
                            >
                              {t(tierTranslationKey(member.tier))}
                            </Badge>
                            {member.milestone ? (
                              <Badge
                                variant="outline"
                                className="h-4.5 px-1.5 text-[10px]"
                              >
                                {member.milestone}
                              </Badge>
                            ) : null}
                            <Badge
                              variant="outline"
                              className="h-4.5 max-w-44 truncate px-1.5 font-mono text-[10px]"
                              title={member.agent_name}
                            >
                              {member.agent_name}
                            </Badge>
                            {member.step_count > 0 ? (
                              <span className="text-2xs text-muted-foreground tabular-nums">
                                {t("stepCount", { count: member.step_count })}
                              </span>
                            ) : null}
                            {canOpen ? (
                              <ArrowUpRightIcon
                                aria-hidden="true"
                                className="ms-auto size-3.5 shrink-0 text-muted-foreground transition-colors group-hover/member:text-primary rtl:-scale-x-100"
                              />
                            ) : null}
                          </div>
                          {member.owned_files || member.status_detail ? (
                            <p
                              dir="auto"
                              className="line-clamp-2 text-2xs text-muted-foreground"
                            >
                              {[member.status_detail, member.owned_files]
                                .filter(Boolean)
                                .join(" · ")}
                            </p>
                          ) : null}
                        </div>
                      )

                      const rowClass =
                        "flex w-full min-w-0 items-start gap-2 rounded-lg border border-border/75 px-3 py-2 text-start"
                      return canOpen ? (
                        <button
                          key={member.conversation_id}
                          type="button"
                          data-testid={`teamwork-board-member-${member.conversation_id}`}
                          title={t("openTranscript")}
                          onClick={() =>
                            setSelectedMemberId(member.conversation_id)
                          }
                          className={cn(
                            rowClass,
                            "group/member cursor-pointer transition-colors hover:border-border hover:bg-muted/40 focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none"
                          )}
                        >
                          {cardInner}
                        </button>
                      ) : (
                        <div
                          key={member.conversation_id}
                          data-testid={`teamwork-board-member-${member.conversation_id}`}
                          className={rowClass}
                        >
                          {cardInner}
                        </div>
                      )
                    })}
                  </div>
                )}
              </section>
            </div>
          ) : (
            <div className="space-y-3">
              {documents.length === 0 ? (
                <p className="py-8 text-center text-xs text-muted-foreground">
                  {t("emptyDocs")}
                </p>
              ) : (
                <>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {documents.map((doc) => {
                      const i18nKey = docTranslationKey(doc.key)
                      const label = i18nKey ? t(i18nKey) : doc.title
                      const isSelected = doc.key === activeDoc?.key
                      return (
                        <Button
                          key={doc.key}
                          type="button"
                          size="xs"
                          variant={isSelected ? "secondary" : "ghost"}
                          onClick={() => setSelectedDocKey(doc.key)}
                          title={doc.file_name}
                        >
                          {label}
                        </Button>
                      )
                    })}
                  </div>
                  {activeDoc ? (
                    <article
                      key={activeDoc.key}
                      data-testid={`teamwork-board-doc-${activeDoc.key}`}
                      className="rounded-lg border border-border/75 bg-card/50 p-3"
                    >
                      <div className="mb-2 flex items-center justify-between gap-2 border-b border-border/50 pb-1.5 text-2xs text-muted-foreground">
                        <span className="font-mono">{activeDoc.file_name}</span>
                      </div>
                      <div
                        dir="auto"
                        className="prose prose-sm dark:prose-invert max-w-none text-xs [&>*:first-child]:mt-0 [&>*:last-child]:mb-0"
                      >
                        <MessageResponse>{activeDoc.content}</MessageResponse>
                      </div>
                    </article>
                  ) : null}
                </>
              )}
            </div>
          )}
        </div>

        {selectedMember ? (
          <SubagentSessionDialog
            key={selectedMember.conversation_id}
            open={open && selectedMember !== null}
            onOpenChange={(nextOpen) => {
              if (!nextOpen) setSelectedMemberId(null)
            }}
            sessionId={selectedMember.conversation_id}
            agentType="antigravity"
            subagentType={selectedMember.agent_name}
            description={selectedMember.role}
            live={
              selectedMember.status === "working" ||
              selectedMember.status === "waiting"
            }
          />
        ) : null}
      </DrawerContent>
    </Drawer>
  )
}
