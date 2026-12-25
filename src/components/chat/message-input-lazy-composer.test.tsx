import { act, cleanup, render, waitFor } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import type { ComponentProps } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { RichComposerHandle } from "./composer/rich-composer"
import {
  clearMessageInputDraftV2,
  loadMessageInputDraftV2,
  saveMessageInputDraftV2,
} from "@/lib/message-input-draft"
import { emitAttachFileToSession } from "@/lib/session-attachment-events"
import type { PromptCapabilitiesInfo } from "@/lib/types"
import enMessages from "@/i18n/messages/en.json"

const composerHandle = vi.hoisted(() => ({
  current: null as RichComposerHandle | null,
}))

vi.mock("./composer/rich-composer", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("./composer/rich-composer")>()
  const React = await import("react")
  const Captured = React.forwardRef<
    RichComposerHandle,
    ComponentProps<typeof actual.RichComposer>
  >((props, ref) => {
    const assign = (handle: RichComposerHandle | null) => {
      composerHandle.current = handle
      if (typeof ref === "function") ref(handle)
      else if (ref) ref.current = handle
    }
    return React.createElement(actual.RichComposer, { ...props, ref: assign })
  })
  Captured.displayName = "CapturedRichComposer"
  return { ...actual, RichComposer: Captured }
})

vi.mock("@/hooks/use-shortcut-settings", () => ({
  useShortcutSettings: () => ({
    shortcuts: {
      send_message: "enter",
      newline_in_message: "shift+enter",
      voice_input: "mod+shift+d",
    },
  }),
}))
vi.mock("@/hooks/use-agent-skills", () => ({ useAgentSkills: () => [] }))
vi.mock("@/hooks/use-built-in-experts", () => ({ useBuiltInExperts: () => [] }))
vi.mock("@/hooks/use-built-in-science", () => ({ useBuiltInScience: () => [] }))
vi.mock("@/hooks/use-enabled-skill-ids", () => ({
  useEnabledSkillIds: () => ({
    enabledIds: new Set(),
    providers: new Map(),
    providersKnown: true,
    ready: false,
    supported: true,
  }),
}))
vi.mock("@/components/chat/composer/use-reference-search", () => ({
  useReferenceSearch: () => async () => [],
}))
vi.mock("@/components/chat/conversation-context-bar", () => ({
  ConversationContextBar: () => <div data-testid="ctx-bar" />,
  ConversationFolderBranchPicker: () => null,
  useConversationFolderBranchPickerVisible: () => false,
}))
vi.mock("./composer-context-usage", () => ({
  ComposerContextUsage: () => null,
}))
vi.mock("./composer-connection-status", () => ({
  ComposerConnectionStatus: () => null,
}))
vi.mock("@/lib/platform", () => ({
  isDesktop: () => false,
  openFileDialog: vi.fn(),
  openUrl: vi.fn(async () => {}),
}))
vi.mock("@/lib/voice/use-composer-voice", async () => {
  const { fakeVoice } = await import("./composer/voice/fake-voice")
  const off = fakeVoice({ visible: false })
  return { useComposerVoice: () => off }
})
vi.mock("@/lib/transport", () => ({
  getActiveRemoteConnectionId: () => null,
  getShellTransport: () => ({ subscribe: () => () => {} }),
  isDesktop: () => false,
  isRemoteDesktopMode: () => false,
}))
vi.mock("@/hooks/use-open-file-target", () => ({
  useOpenFileTarget: () => async () => {},
}))
vi.mock("@/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api")>()),
  quickMessagesList: vi.fn(async () => []),
  uploadAttachment: vi.fn(() => new Promise(() => {})),
}))
vi.mock("@/hooks/use-appearance", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/use-appearance")>()),
  useZoomLevel: () => ({ zoomLevel: 100, setZoomLevel: () => {} }),
}))

import { MessageInput } from "./message-input"

const CAPS: PromptCapabilitiesInfo = {
  image: true,
  audio: false,
  embedded_context: true,
}

function renderInput(props: Partial<ComponentProps<typeof MessageInput>> = {}) {
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <MessageInput onSend={vi.fn()} promptCapabilities={CAPS} {...props} />
    </NextIntlClientProvider>
  )
}

describe("MessageInput lazyMountComposer & unmount draft flush", () => {
  const draftKey = "test:lazy-composer-draft"

  beforeEach(() => {
    clearMessageInputDraftV2(draftKey)
    composerHandle.current = null
  })

  afterEach(() => {
    cleanup()
    clearMessageInputDraftV2(draftKey)
    composerHandle.current = null
    vi.useRealTimers()
  })

  it("defers mounting RichComposer until first reveal and hydrates saved draft", async () => {
    saveMessageInputDraftV2(draftKey, {
      type: "doc",
      content: [
        { type: "paragraph", content: [{ type: "text", text: "saved text" }] },
      ],
    })

    const { container, rerender } = renderInput({
      draftStorageKey: draftKey,
      attachmentTabId: "tab-lazy",
      lazyMountComposer: true,
      isActive: false,
    })

    expect(container.querySelector('[role="textbox"]')).toBeNull()
    expect(composerHandle.current).toBeNull()
    expect(
      container.querySelector("[data-lazy-composer-placeholder]")
    ).not.toBeNull()

    // Attachment events while lazy do not throw when editor is not mounted yet.
    act(() => {
      emitAttachFileToSession({ tabId: "tab-lazy", path: "/repo/a.ts" })
    })

    // Reveal the tab for the first time.
    rerender(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <MessageInput
          onSend={vi.fn()}
          promptCapabilities={CAPS}
          draftStorageKey={draftKey}
          attachmentTabId="tab-lazy"
          lazyMountComposer={false}
          isActive
        />
      </NextIntlClientProvider>
    )

    await waitFor(
      () =>
        expect(container.querySelector('[role="textbox"]')?.textContent).toBe(
          "saved text"
        ),
      { timeout: 5000 }
    )
    expect(composerHandle.current).not.toBeNull()
  })

  it("flushes pending debounced draft saves when unmounting before 300ms", async () => {
    const { container, unmount } = renderInput({
      draftStorageKey: draftKey,
      lazyMountComposer: false,
      isActive: true,
    })

    await waitFor(
      () => expect(composerHandle.current?.getEditor()).toBeTruthy(),
      { timeout: 5000 }
    )
    expect(container.querySelector('[role="textbox"]')).not.toBeNull()

    // Schedule a debounced draft save via Tiptap edit without waiting 300ms.
    act(() => {
      composerHandle.current?.setText("typed right before hibernation")
    })

    // Unmount immediately before the 300ms timer fires.
    unmount()

    const loaded = loadMessageInputDraftV2(draftKey)
    expect(loaded).not.toBeNull()
    expect(loaded?.kind).toBe("doc")
    if (loaded?.kind === "doc") {
      expect(JSON.stringify(loaded.doc)).toContain(
        "typed right before hibernation"
      )
    }
  })
})
