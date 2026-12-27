import { getTransport } from "@/lib/transport"
import { isTurnInProgressRejection, TurnBusyError } from "@/lib/turn-busy"
import type { AgentType, FolderDetail } from "@/lib/types"

export function makeConversationTabId(
  folderId: number,
  agentType: AgentType,
  conversationId: number
): string {
  return `conv-${folderId}-${agentType}-${conversationId}`
}

export interface ConversationHandoffLinkInfo {
  conversationId: number
  folderId: number | null
  agentType: AgentType
  title: string | null
  status: string | null
  createdAt: string
  available: boolean
}

export interface ConversationHandoffTrail {
  incoming: ConversationHandoffLinkInfo | null
  outgoing: ConversationHandoffLinkInfo[]
}

export interface PortableHandoffPreview {
  sourceConversationId: number
  sourceAgentType: AgentType
  sourceTitle: OptionString
  folderId: number
  isChat: boolean
  totalTurns: number
  includedTurns: number
  truncated: boolean
  touchedFiles: string[]
  contextMarkdown: string
  charCount: number
  estimatedTokens: number
  sourceBusy: boolean
}

type OptionString = string | null

export interface CreateConversationHandoffInput {
  sourceConversationId: number
  targetAgentType: AgentType
  continuationPrompt?: string | null
  modeId?: string | null
  configValues?: Record<string, string> | null
  budgetChars?: number | null
  contextMarkdown?: string | null
}

export interface CreateConversationHandoffResult {
  conversationId: number
  folderId: number
  folder?: FolderDetail | null
  agentType: AgentType
  title: string | null
  promptEnvelope: string
}

export async function previewConversationHandoff(
  sourceConversationId: number,
  budgetChars?: number | null
): Promise<PortableHandoffPreview> {
  return getTransport().call("preview_conversation_handoff", {
    sourceConversationId,
    budgetChars: budgetChars ?? null,
  })
}

export async function createConversationHandoff(
  input: CreateConversationHandoffInput
): Promise<CreateConversationHandoffResult> {
  try {
    return await getTransport().call("create_conversation_handoff", {
      input: {
        sourceConversationId: input.sourceConversationId,
        targetAgentType: input.targetAgentType,
        continuationPrompt: input.continuationPrompt ?? null,
        modeId: input.modeId ?? null,
        configValues: input.configValues ?? null,
        budgetChars: input.budgetChars ?? null,
        contextMarkdown: input.contextMarkdown ?? null,
      },
    })
  } catch (e) {
    if (isTurnInProgressRejection(e)) throw new TurnBusyError()
    throw e
  }
}

export async function getConversationHandoffs(
  conversationId: number
): Promise<ConversationHandoffTrail> {
  return getTransport().call("get_conversation_handoffs", {
    conversationId,
  })
}
