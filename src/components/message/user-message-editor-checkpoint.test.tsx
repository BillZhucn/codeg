import { cleanup, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import zhCNMessages from "@/i18n/messages/zh-CN.json"
import type { WorktreeCheckpointRestorePreview } from "@/lib/worktree-checkpoints-api"

const mockPreview = vi.hoisted(() =>
  vi.fn<() => Promise<WorktreeCheckpointRestorePreview>>()
)

vi.mock("@/hooks/use-web-link", () => ({ useWebLinkDown: () => false }))
vi.mock("@/lib/worktree-checkpoints-api", () => ({
  previewWorktreeCheckpointRestore: mockPreview,
}))
vi.mock("@/lib/api", () => ({}))

import { UserMessageEditor } from "./message-list-view"

beforeEach(() => {
  mockPreview.mockReset()
})

afterEach(() => {
  cleanup()
})

describe("UserMessageEditor worktree checkpoint restore toggle", () => {
  const labels = zhCNMessages.Folder.chat.messageList

  it("hides checkpoint options when conversation is not in an eligible worktree", async () => {
    mockPreview.mockResolvedValue({
      eligible: false,
      available: false,
      reason: "not_linked_worktree",
      changedFilesCount: 0,
      restoredOrModifiedCount: 0,
      removedFilesCount: 0,
      sampleChangedPaths: [],
      hasExternalChangesSinceLastTurn: false,
    })

    const onSubmit = vi.fn(async () => {})
    render(
      <NextIntlClientProvider locale="zh-CN" messages={zhCNMessages}>
        <UserMessageEditor
          initialText="修改架构方案"
          disabled={false}
          editMode="branch"
          checkpointQuery={{
            conversationId: 77,
            turnId: "turn-2",
            agentMessageId: "u-1",
            userIndex: 1,
          }}
          onCancel={() => {}}
          onSubmit={onSubmit}
        />
      </NextIntlClientProvider>
    )

    await waitFor(() => expect(mockPreview).toHaveBeenCalledTimes(1))
    expect(screen.queryByRole("radiogroup")).toBeNull()

    const user = userEvent.setup()
    await user.click(
      screen.getByRole("button", { name: labels.editMessageSend })
    )
    expect(onSubmit).toHaveBeenCalledWith("修改架构方案")
  })

  it("lets the user choose restoring worktree files and displays safety hint when external edits exist", async () => {
    mockPreview.mockResolvedValue({
      eligible: true,
      available: true,
      userIndex: 1,
      checkpointId: "cp-2",
      changedFilesCount: 3,
      restoredOrModifiedCount: 2,
      removedFilesCount: 1,
      sampleChangedPaths: ["src/lib.rs", "README.md", "src/extra.rs"],
      hasExternalChangesSinceLastTurn: true,
    })

    const onSubmit = vi.fn(async () => {})
    render(
      <NextIntlClientProvider locale="zh-CN" messages={zhCNMessages}>
        <UserMessageEditor
          initialText="改为方案 B"
          disabled={false}
          editMode="branch"
          checkpointQuery={{
            conversationId: 88,
            turnId: "turn-2",
            agentMessageId: "u-1",
            userIndex: 1,
          }}
          onCancel={() => {}}
          onSubmit={onSubmit}
        />
      </NextIntlClientProvider>
    )

    const group = await screen.findByRole("radiogroup", {
      name: labels.checkpointRestoreModeLabel,
    })
    expect(group).toBeTruthy()
    const radios = screen.getAllByRole("radio")
    expect(radios).toHaveLength(2)
    expect(radios[0]).toBeChecked()
    expect(radios[1]).not.toBeChecked()
    expect(screen.queryByText(labels.checkpointSafetyBackupHint)).toBeNull()

    const user = userEvent.setup()
    await user.click(radios[1])
    expect(radios[1]).toBeChecked()
    expect(screen.getByText(labels.checkpointSafetyBackupHint)).toBeTruthy()

    await user.click(
      screen.getByRole("button", { name: labels.editMessageSend })
    )
    expect(onSubmit).toHaveBeenCalledWith("改为方案 B", {
      restoreFiles: true,
    })
  })
})
