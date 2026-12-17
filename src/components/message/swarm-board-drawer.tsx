"use client"

import { useCallback, useMemo, useState } from "react"
import { useLocale, useTranslations } from "next-intl"
import {
  ArrowDownWideNarrow,
  ArrowUpNarrowWide,
  ArrowUpRightIcon,
  ListChecks,
  Loader2,
  MessagesSquare,
  RefreshCw,
  Target,
  Users,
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
import { useAntigravitySwarmBoard } from "@/hooks/use-antigravity-swarm-board"
import { useHistoryBackDismiss } from "@/hooks/use-history-back-dismiss"
import type { AntigravitySwarmPost } from "@/lib/types"
import { cn } from "@/lib/utils"

interface SwarmBoardDrawerProps {
  sessionId: string
  liveHint?: boolean
  open: boolean
  onOpenChange: (open: boolean) => void
}

type SwarmBoardTab = "overview" | "board"
type PostSortOrder = "desc" | "asc"

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

function formatPostTimestamp(
  raw: string | null,
  locale: string
): string | null {
  if (!raw) return null
  const ms = Date.parse(raw)
  if (!Number.isFinite(ms)) return raw
  try {
    return new Intl.DateTimeFormat(locale, {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    }).format(new Date(ms))
  } catch {
    return raw
  }
}

export function SwarmStatusBadge({ status }: { status: string }) {
  const t = useTranslations("Folder.chat.swarmBoard")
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
          {t("status.stopped")}
        </Badge>
      )
  }
}

function postMatchesMemberFilter(
  post: AntigravitySwarmPost,
  memberName: string
): boolean {
  if (post.agent === memberName) return true
  const mentionRe = new RegExp(
    `@${escapeRegExp(memberName)}(?![a-zA-Z0-9_-])`,
    "i"
  )
  return mentionRe.test(post.text)
}

export function SwarmBoardDrawer({
  sessionId,
  liveHint = false,
  open,
  onOpenChange,
}: SwarmBoardDrawerProps) {
  const t = useTranslations("Folder.chat.swarmBoard")
  const locale = useLocale()
  const [tab, setTab] = useState<SwarmBoardTab>("overview")
  const [memberFilter, setMemberFilter] = useState<string | null>(null)
  const [sortOrder, setSortOrder] = useState<PostSortOrder>("desc")
  const [selectedMemberName, setSelectedMemberName] = useState<string | null>(
    null
  )

  const handleOpenChange = useCallback(
    (next: boolean) => {
      if (!next) setSelectedMemberName(null)
      onOpenChange(next)
    },
    [onOpenChange]
  )

  useHistoryBackDismiss(open, () => handleOpenChange(false))

  const { board, loading, refreshing, error, refresh } =
    useAntigravitySwarmBoard({
      sessionId,
      active: open,
      liveHint,
      postsLimit: 200,
    })

  const members = useMemo(() => board?.members ?? [], [board?.members])
  const selectedMember = useMemo(
    () =>
      selectedMemberName
        ? (members.find((m) => m.name === selectedMemberName) ?? null)
        : null,
    [members, selectedMemberName]
  )
  const posts = useMemo(() => board?.posts ?? [], [board?.posts])
  const activeCount = useMemo(
    () =>
      members.filter((m) => m.status === "working" || m.status === "waiting")
        .length,
    [members]
  )

  const filteredPosts = useMemo(() => {
    const base =
      memberFilter == null
        ? posts
        : posts.filter((post) => postMatchesMemberFilter(post, memberFilter))
    if (sortOrder === "desc") {
      return [...base].reverse()
    }
    return base
  }, [posts, memberFilter, sortOrder])

  const boardTitle = board?.title || t("title")
  const activeRun = activeCount > 0 || (liveHint && board != null)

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
        <DrawerTitle className="sr-only">{boardTitle}</DrawerTitle>
        <DrawerDescription className="sr-only">
          {t("activeSummary", { active: activeCount, total: members.length })}
        </DrawerDescription>

        <header className="flex shrink-0 flex-col gap-2 border-b border-border px-4 py-3 pr-12">
          <div className="flex items-center gap-2">
            <Users
              className="size-4 shrink-0 text-primary"
              aria-hidden="true"
            />
            <div className="flex min-w-0 flex-1 flex-col">
              <div className="flex min-w-0 items-center gap-1.5">
                <span className="truncate text-sm font-semibold">
                  {boardTitle}
                </span>
                {activeRun ? (
                  <span
                    aria-hidden="true"
                    className="size-1.5 shrink-0 rounded-full bg-emerald-500 motion-safe:animate-pulse"
                  />
                ) : null}
              </div>
              {board ? (
                <span className="truncate text-xs text-muted-foreground tabular-nums">
                  {t("activeSummary", {
                    active: activeCount,
                    total: members.length,
                  })}
                  {" · "}
                  {t("postCount", { count: board.total_posts })}
                </span>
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

          <div
            role="tablist"
            aria-label={boardTitle}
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
              aria-selected={tab === "board"}
              variant={tab === "board" ? "secondary" : "ghost"}
              size="xs"
              onClick={() => setTab("board")}
              className="gap-1.5"
            >
              <MessagesSquare className="size-3.5" aria-hidden="true" />
              {t("tabs.board")}
              {board ? (
                <span className="text-muted-foreground tabular-nums">
                  ({board.total_posts})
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
          ) : !board ? (
            <p className="py-8 text-center text-xs text-muted-foreground">
              {t("emptyBoard")}
            </p>
          ) : tab === "overview" ? (
            <div className="space-y-4">
              {board.plan && (board.plan.goal_title || board.plan.goal_line) ? (
                <section className="rounded-lg border border-border/80 bg-muted/30 p-3">
                  <div className="flex items-center gap-1.5 text-2xs font-medium text-muted-foreground">
                    <Target className="size-3.5" aria-hidden="true" />
                    <span>{t("goalTitle")}</span>
                  </div>
                  {board.plan.goal_title ? (
                    <p
                      dir="auto"
                      className="mt-1 text-xs font-semibold text-foreground"
                    >
                      {board.plan.goal_title}
                    </p>
                  ) : null}
                  {board.plan.goal_line ? (
                    <p
                      dir="auto"
                      className="mt-0.5 text-xs text-muted-foreground"
                    >
                      {board.plan.goal_line}
                    </p>
                  ) : null}
                </section>
              ) : null}

              {board.plan && board.plan.threads.length > 0 ? (
                <section className="space-y-1.5">
                  <h4 className="text-2xs font-medium text-muted-foreground">
                    {t("threadsTitle")}
                  </h4>
                  <div className="space-y-1.5">
                    {board.plan.threads.map((thread) => (
                      <div
                        key={thread.id}
                        className="rounded-lg border border-border/70 px-3 py-2"
                      >
                        <p
                          dir="auto"
                          className="text-xs font-medium text-foreground"
                        >
                          {thread.title}
                        </p>
                        {thread.goal ? (
                          <p
                            dir="auto"
                            className="mt-0.5 text-2xs text-muted-foreground"
                          >
                            {thread.goal}
                          </p>
                        ) : null}
                        {thread.tasks.length > 0 ? (
                          <ul className="mt-1.5 space-y-0.5 border-t border-border/50 pt-1.5">
                            {thread.tasks.map((task, idx) => (
                              <li
                                key={`${thread.id}-task-${idx}`}
                                dir="auto"
                                className="text-2xs text-foreground/85"
                              >
                                • {task}
                              </li>
                            ))}
                          </ul>
                        ) : null}
                      </div>
                    ))}
                  </div>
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
                      const task = board.plan?.tasks[member.name] ?? null
                      const isCoordinator =
                        member.role.toLowerCase() === "coordinator"

                      const cardInner = (
                        <div className="flex min-w-0 flex-1 flex-col gap-1">
                          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                            <span
                              className={cn(
                                "truncate text-xs font-semibold text-foreground",
                                canOpen &&
                                  "transition-colors group-hover/member:text-primary"
                              )}
                            >
                              {member.name}
                            </span>
                            <SwarmStatusBadge status={member.status} />
                            <Badge
                              variant="secondary"
                              className="h-4.5 px-1.5 text-[10px]"
                            >
                              {isCoordinator
                                ? t("role.coordinator")
                                : t("role.worker")}
                            </Badge>
                            {member.model ? (
                              <Badge
                                variant="outline"
                                className="h-4.5 max-w-44 truncate px-1.5 font-mono text-[10px]"
                                title={member.model}
                              >
                                {member.model}
                              </Badge>
                            ) : null}
                            {member.workspace_mode === "share" ? (
                              <Badge
                                variant="outline"
                                className="h-4.5 px-1.5 text-[10px]"
                              >
                                {t("workspaceShare")}
                              </Badge>
                            ) : member.workspace_mode === "branch" ? (
                              <Badge
                                variant="outline"
                                className="h-4.5 px-1.5 text-[10px]"
                              >
                                {t("workspaceBranch")}
                              </Badge>
                            ) : null}
                            {canOpen ? (
                              <ArrowUpRightIcon
                                aria-hidden="true"
                                className="ms-auto size-3.5 shrink-0 text-muted-foreground transition-colors group-hover/member:text-primary rtl:-scale-x-100"
                              />
                            ) : null}
                          </div>
                          {task ? (
                            <p
                              dir="auto"
                              className="line-clamp-2 text-2xs text-muted-foreground"
                            >
                              {task}
                            </p>
                          ) : null}
                        </div>
                      )

                      const rowClass =
                        "flex w-full min-w-0 items-start gap-2 rounded-lg border border-border/75 px-3 py-2 text-start"
                      return canOpen ? (
                        <button
                          key={member.name}
                          type="button"
                          data-testid={`swarm-board-member-${member.name}`}
                          title={t("openTranscript")}
                          onClick={() => setSelectedMemberName(member.name)}
                          className={cn(
                            rowClass,
                            "group/member cursor-pointer transition-colors hover:border-border hover:bg-muted/40 focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none"
                          )}
                        >
                          {cardInner}
                        </button>
                      ) : (
                        <div
                          key={member.name}
                          data-testid={`swarm-board-member-${member.name}`}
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
              <div className="flex flex-wrap items-center gap-1.5">
                <Button
                  type="button"
                  size="xs"
                  variant={memberFilter === null ? "secondary" : "ghost"}
                  onClick={() => setMemberFilter(null)}
                >
                  {t("filterAll")}
                </Button>
                {members.map((member) => (
                  <Button
                    key={`filter-${member.name}`}
                    type="button"
                    size="xs"
                    variant={
                      memberFilter === member.name ? "secondary" : "ghost"
                    }
                    onClick={() =>
                      setMemberFilter((prev) =>
                        prev === member.name ? null : member.name
                      )
                    }
                  >
                    @{member.name}
                  </Button>
                ))}
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  className="ms-auto gap-1"
                  onClick={() =>
                    setSortOrder((prev) => (prev === "desc" ? "asc" : "desc"))
                  }
                >
                  {sortOrder === "desc" ? (
                    <>
                      <ArrowDownWideNarrow
                        className="size-3.5"
                        aria-hidden="true"
                      />
                      {t("sortNewest")}
                    </>
                  ) : (
                    <>
                      <ArrowUpNarrowWide
                        className="size-3.5"
                        aria-hidden="true"
                      />
                      {t("sortOldest")}
                    </>
                  )}
                </Button>
              </div>

              {board.total_posts > board.posts.length ? (
                <p className="text-2xs text-muted-foreground">
                  {t("showingLatestPosts", {
                    shown: board.posts.length,
                    total: board.total_posts,
                  })}
                </p>
              ) : null}

              {filteredPosts.length === 0 ? (
                <p className="py-8 text-center text-xs text-muted-foreground">
                  {posts.length === 0
                    ? t("emptyPosts")
                    : t("emptyFilteredPosts")}
                </p>
              ) : (
                <div className="space-y-2">
                  {filteredPosts.map((post) => {
                    const formattedTime = formatPostTimestamp(post.time, locale)
                    return (
                      <article
                        key={`${post.seq}-${post.agent}`}
                        data-testid={`swarm-board-post-${post.seq}`}
                        className="rounded-lg border border-border/75 bg-card/50 p-3"
                      >
                        <div className="mb-1.5 flex flex-wrap items-center gap-1.5 text-2xs">
                          <span className="font-mono text-muted-foreground tabular-nums">
                            #{post.seq}
                          </span>
                          <Badge
                            variant="secondary"
                            className="h-4.5 px-1.5 text-[10px]"
                          >
                            {post.agent}
                          </Badge>
                          {post.kind === "brief" ? (
                            <Badge
                              variant="outline"
                              className="h-4.5 px-1.5 text-[10px]"
                            >
                              {t("briefBadge")}
                            </Badge>
                          ) : null}
                          {formattedTime ? (
                            <span className="ms-auto text-muted-foreground tabular-nums">
                              {formattedTime}
                            </span>
                          ) : null}
                        </div>
                        <div
                          dir="auto"
                          className="prose prose-sm dark:prose-invert max-w-none text-xs [&>*:first-child]:mt-0 [&>*:last-child]:mb-0"
                        >
                          <MessageResponse>{post.text}</MessageResponse>
                        </div>
                      </article>
                    )
                  })}
                </div>
              )}
            </div>
          )}
        </div>

        {selectedMember?.conversation_id ? (
          <SubagentSessionDialog
            key={selectedMember.conversation_id}
            open={open && selectedMember !== null}
            onOpenChange={(nextOpen) => {
              if (!nextOpen) setSelectedMemberName(null)
            }}
            sessionId={selectedMember.conversation_id}
            agentType="antigravity"
            subagentType={selectedMember.name}
            description={
              selectedMember.model ??
              board?.plan?.tasks[selectedMember.name] ??
              null
            }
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
