import { getTransport } from "@/lib/transport"

export interface PreviewWorktreeCheckpointRestoreInput {
  conversationId: number
  itemId?: string | null
  turnId?: string | null
  agentMessageId?: string | null
  userIndex?: number | null
  text?: string | null
}

export interface WorktreeRestoreOptions {
  restoreFiles: true
  previewToken: string
}

export interface WorktreeCheckpointRestorePreview {
  eligible: boolean
  available: boolean
  reason?: string | null
  userIndex?: number | null
  checkpointId?: string | null
  previewToken?: string | null
  checkpointCreatedAt?: string | null
  changedFilesCount: number
  restoredOrModifiedCount: number
  removedFilesCount: number
  sampleChangedPaths: string[]
  hasExternalChangesSinceLastTurn: boolean
}

export async function previewWorktreeCheckpointRestore(
  input: PreviewWorktreeCheckpointRestoreInput
): Promise<WorktreeCheckpointRestorePreview> {
  return getTransport().call("preview_worktree_checkpoint_restore", { input })
}
