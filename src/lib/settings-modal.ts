import {
  parseAgentInstanceId,
  type AgentInstanceId,
} from "@/lib/agent-contract"
import type { AgentType } from "@/lib/types"

export type SettingsModalHref =
  | "/settings/appearance"
  | "/settings/general"
  | "/settings/collaboration"
  | "/settings/agents"
  | "/settings/model-providers"
  | "/settings/quick-messages"
  | "/settings/voice"
  | "/settings/browser"
  | "/settings/computer-use"
  | "/settings/shortcuts"
  | "/settings/version-control"
  | "/settings/chat-channels"
  | "/settings/remote-access"
  | "/settings/logs"
  | "/settings/system"

export const DEFAULT_SETTINGS_HREF: SettingsModalHref = "/settings/appearance"

const SETTINGS_SLUG_MAP: Readonly<Record<string, SettingsModalHref>> = {
  appearance: "/settings/appearance",
  general: "/settings/general",
  collaboration: "/settings/collaboration",
  agents: "/settings/agents",
  "model-providers": "/settings/model-providers",
  "quick-messages": "/settings/quick-messages",
  voice: "/settings/voice",
  browser: "/settings/browser",
  "computer-use": "/settings/computer-use",
  shortcuts: "/settings/shortcuts",
  "version-control": "/settings/version-control",
  "chat-channels": "/settings/chat-channels",
  "remote-access": "/settings/remote-access",
  "web-service": "/settings/remote-access",
  logs: "/settings/logs",
  system: "/settings/system",
}

export function resolveSettingsModalHref(
  sectionOrHref?: string | null
): SettingsModalHref {
  if (!sectionOrHref) return DEFAULT_SETTINGS_HREF
  const trimmed = sectionOrHref.trim()
  if (!trimmed) return DEFAULT_SETTINGS_HREF

  const withoutQueryOrHash = trimmed.split(/[?#]/, 1)[0] ?? ""
  const withoutHtml = withoutQueryOrHash
    .replace(/\/index\.html$/, "")
    .replace(/\.html$/, "")
  const withoutTrailingSlash = withoutHtml.replace(/\/+$/, "")
  const slug = withoutTrailingSlash
    .replace(/^\/?settings\/?/, "")
    .replace(/^\/+/, "")

  return SETTINGS_SLUG_MAP[slug] ?? DEFAULT_SETTINGS_HREF
}

export function normalizeSettingsAgentType(
  agentType?: string | null
): AgentType | null {
  if (!agentType) return null
  const trimmed = agentType.trim()
  if (!trimmed) return null
  return /^(?:[a-z0-9_]+|custom:[a-z0-9][a-z0-9_.-]*)$/.test(trimmed)
    ? (trimmed as AgentType)
    : null
}

function sourceOf(
  agent: AgentType | null,
  source?: string | null
): AgentInstanceId | null {
  return agent && source && parseAgentInstanceId(source)?.kind === agent
    ? source
    : null
}

export interface SettingsModalState {
  open: boolean
  href: SettingsModalHref
  agentType: AgentType | null
  source: AgentInstanceId | null
  requestId: number
}

const INITIAL_STATE: SettingsModalState = {
  open: false,
  href: DEFAULT_SETTINGS_HREF,
  agentType: null,
  source: null,
  requestId: 0,
}

let state: SettingsModalState = INITIAL_STATE
let hostCount = 0
const listeners = new Set<() => void>()

function emit(): void {
  for (const listener of [...listeners]) {
    listener()
  }
}

export function registerSettingsModalHost(): () => void {
  hostCount += 1
  return () => {
    hostCount = Math.max(0, hostCount - 1)
    if (hostCount === 0 && state.open) {
      state = { ...state, open: false, agentType: null, source: null }
      emit()
    }
  }
}

export function hasSettingsModalHost(): boolean {
  return hostCount > 0
}

export function subscribeSettingsModal(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function getSettingsModalState(): SettingsModalState {
  return state
}

export function isSettingsModalOpen(): boolean {
  return state.open
}

export function openSettingsModal(options?: {
  section?: string | null
  agentType?: AgentType | null
  source?: AgentInstanceId | null
}): void {
  const hasSection =
    typeof options?.section === "string" && options.section.trim().length > 0
  const hasAgent =
    typeof options?.agentType === "string" &&
    options.agentType.trim().length > 0

  if (state.open && !hasSection && !hasAgent) {
    return
  }

  const targetSection = hasSection
    ? options?.section
    : hasAgent
      ? "agents"
      : null
  const href = resolveSettingsModalHref(targetSection)
  const agentType =
    href === "/settings/agents"
      ? normalizeSettingsAgentType(options?.agentType)
      : null

  state = {
    open: true,
    href,
    agentType,
    source: sourceOf(agentType, options?.source),
    requestId: state.requestId + 1,
  }
  emit()
}

export function navigateSettingsModal(href: string): void {
  let parsedAgent: string | null = null
  let source: string | null = null
  const queryIndex = href.indexOf("?")
  if (queryIndex !== -1) {
    const queryAndHash = href.slice(queryIndex + 1)
    const query = queryAndHash.split("#", 1)[0] ?? ""
    const params = new URLSearchParams(query)
    parsedAgent = params.get("agent")
    source = params.get("source")
  }

  const nextHref = resolveSettingsModalHref(href)
  const nextAgent =
    nextHref === "/settings/agents"
      ? normalizeSettingsAgentType(parsedAgent)
      : null

  const nextSource = sourceOf(nextAgent, source)
  if (
    state.href === nextHref &&
    state.agentType === nextAgent &&
    state.source === nextSource
  ) {
    return
  }

  state = {
    ...state,
    href: nextHref,
    agentType: nextAgent,
    source: nextSource,
    requestId: nextAgent !== null ? state.requestId + 1 : state.requestId,
  }
  emit()
}

export function closeSettingsModal(): void {
  if (!state.open) return
  state = { ...state, open: false, agentType: null, source: null }
  emit()
}

export function resetSettingsModalForTests(): void {
  hostCount = 0
  state = INITIAL_STATE
  emit()
}
