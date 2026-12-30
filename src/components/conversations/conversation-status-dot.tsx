"use client"

import type { ReactNode } from "react"
import type { ConversationStatus } from "@/lib/types"
import { STATUS_COLORS } from "@/lib/types"
import type { AttentionKind } from "@/lib/conversation-attention"
import { cn } from "@/lib/utils"

type ConversationStatusDotSize = "xs" | "sm" | "md"

interface ConversationStatusDotProps {
  status?: ConversationStatus | null
  size?: ConversationStatusDotSize
  className?: string
  title?: string
  children?: ReactNode
  /**
   * 会话停下来等用户，用户不动它就不会继续（见 `conversation-attention`）。
   * 它优先于 `status`：一个等待你回答的会话同时还是 `in_progress`，若照常画成
   * 运行中的琥珀色，恰好抹掉了这个标记存在的意义。
   *
   * 几种等待只用一个静态紫色圆点表示，具体是哪一种由调用方的 `title` 和卡片
   * 上的悬停提示说明，不由 6 像素的圆点区分。圆点不加外圈、不加动画，减少多个
   * 会话同时等待时的视觉干扰，并保留调用方指定的尺寸和定位。
   */
  attention?: AttentionKind | null
  /** 用户自己停止的那一轮（见 `conversation-outcome`）：灰色，不用失败的红色。 */
  stopped?: boolean

  /**
   * 后台运行已结束但用户尚未查看结果：仅在没有 `attention` 且不是 `in_progress`
   * 时生效。正常结束为翠绿色，取消/中断为红色，静态不闪。
   */
  unchecked?: boolean
}

const SIZE_CLASS: Record<ConversationStatusDotSize, string> = {
  xs: "h-1 w-1",
  sm: "h-1.5 w-1.5",
  md: "h-2 w-2",
}

const FALLBACK_COLOR = "bg-gray-400 dark:bg-gray-500"

/** 等待你处理的会话统一用紫色，与侧栏等待图标、文件夹等待计数同一个色系。 */
const ATTENTION_COLOR = "bg-violet-500 dark:bg-violet-400"
const UNCHECKED_READY_COLOR = "bg-emerald-500 dark:bg-emerald-400"
const UNCHECKED_FAILED_COLOR = "bg-red-500 dark:bg-red-400"

export function ConversationStatusDot({
  status,
  size = "md",
  className,
  title,
  children,
  attention,
  unchecked = false,
  stopped = false,
}: ConversationStatusDotProps) {
  const showUnchecked =
    Boolean(unchecked) && !stopped && !attention && status !== "in_progress"
  const uncheckedState = showUnchecked
    ? status === "cancelled"
      ? "failed"
      : "true"
    : undefined
  const colorClass = attention
    ? ATTENTION_COLOR
    : showUnchecked
      ? status === "cancelled"
        ? UNCHECKED_FAILED_COLOR
        : UNCHECKED_READY_COLOR
      : (!stopped && status && STATUS_COLORS[status]) || FALLBACK_COLOR
  return (
    <span
      // 种类落在 DOM 上，测试（以及将来可能的 CSS）无需读颜色就能区分几种等待。
      data-attention={attention ?? undefined}
      data-unchecked={uncheckedState}
      className={cn(
        "inline-flex shrink-0 items-center justify-center rounded-full",
        SIZE_CLASS[size],
        colorClass,
        className
      )}
      title={title}
      aria-hidden={title ? undefined : true}
    >
      {children}
    </span>
  )
}
