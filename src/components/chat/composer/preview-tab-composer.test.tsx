import { Editor } from "@tiptap/core"
import { Selection } from "@tiptap/pm/state"
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import type { ComponentProps } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import enMessages from "@/i18n/messages/en.json"
import {
  FILE_TREE_DND_MIME,
  resolveFileTreeDropZone,
} from "@/lib/file-tree-dnd"
import { requestComposerDraft } from "@/lib/extensions/composer-draft"
import {
  emitAppendTextToSession,
  emitAttachFileToSession,
  emitAttachPageToSession,
  emitAttachSessionToSession,
} from "@/lib/session-attachment-events"
import type {
  DbConversationSummary,
  PromptCapabilitiesInfo,
  PromptInputBlock,
} from "@/lib/types"

import { ChatInput } from "../chat-input"
import { ConversationShell } from "../conversation-shell"
import { restoreBlocksIntoEditor } from "./composer-commands"
import { buildComposerExtensions } from "./editor-config"
import { RichComposer, type RichComposerHandle } from "./rich-composer"
import { useComposerAttachments } from "./use-composer-attachments"

const composerHandle = vi.hoisted(() => ({
  current: null as RichComposerHandle | null,
}))

vi.mock("./rich-composer", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./rich-composer")>()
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

type ComposerAttachmentsApi = ReturnType<typeof useComposerAttachments>
const attachmentsCapture = vi.hoisted(() => ({
  current: null as ComposerAttachmentsApi | null,
}))

vi.mock("./use-composer-attachments", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("./use-composer-attachments")>()
  return {
    ...actual,
    useComposerAttachments: (
      ...args: Parameters<typeof actual.useComposerAttachments>
    ) => {
      const real = actual.useComposerAttachments(...args)
      attachmentsCapture.current = real
      return real
    },
  }
})

const uploadMock = vi.hoisted(() => ({
  fn: vi.fn<
    (file: File) => Promise<{
      path: string
      name: string
      size: number
      mimeType: string | null
    }>
  >(),
}))

vi.mock("@/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api")>()),
  quickMessagesList: vi.fn(async () => []),
  uploadAttachment: (file: File) => uploadMock.fn(file),
}))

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
  ConversationContextBar: ({
    extraContent,
  }: {
    extraContent?: React.ReactNode
  }) => <div data-testid="ctx-bar">{extraContent}</div>,
  ConversationFolderBranchPicker: () => null,
  useConversationFolderBranchPickerVisible: () => false,
}))
vi.mock("../composer-context-usage", () => ({
  ComposerContextUsage: () => null,
}))
vi.mock("../composer-connection-status", () => ({
  ComposerConnectionStatus: () => null,
}))
vi.mock("@/lib/platform", () => ({
  isDesktop: () => false,
  openFileDialog: vi.fn(),
  openUrl: vi.fn(async () => {}),
}))
vi.mock("@/lib/voice/use-composer-voice", async () => {
  const { fakeVoice } = await import("./voice/fake-voice")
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
vi.mock("@/lib/turn-busy", () => ({
  isNoActiveTurnRejection: vi.fn(() => false),
}))
vi.mock("sonner", () => ({
  toast: { error: vi.fn(), info: vi.fn(), success: vi.fn(), dismiss: vi.fn() },
}))
vi.mock("@/hooks/use-appearance", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/use-appearance")>()),
  useZoomLevel: () => ({ zoomLevel: 100, setZoomLevel: () => {} }),
}))

const CAPS: PromptCapabilitiesInfo = {
  image: false,
  audio: false,
  embedded_context: false,
}

const CAPS_EMBED: PromptCapabilitiesInfo = {
  image: true,
  audio: false,
  embedded_context: true,
}

/** Shared rAF drain helper flushing queued animation frames in jsdom. */
async function drainRafs(rounds = 3) {
  for (let i = 0; i < rounds; i++) {
    await act(async () => {
      await new Promise<void>((resolve) => {
        requestAnimationFrame(() => resolve())
      })
    })
  }
}

function makeDataTransfer(
  entries: Record<string, string>,
  files: File[] = []
): DataTransfer {
  const types = [...Object.keys(entries)]
  if (files.length > 0 && !types.includes("Files")) types.push("Files")
  return {
    types,
    files: files as unknown as FileList,
    dropEffect: "none",
    effectAllowed: "all",
    getData: (format: string) => entries[format] ?? "",
    setData: () => {},
  } as unknown as DataTransfer
}

function renderChatInput(
  props: Partial<ComponentProps<typeof ChatInput>> = {}
) {
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <ChatInput
        status={null}
        promptCapabilities={CAPS_EMBED}
        onSend={vi.fn()}
        onCancel={vi.fn()}
        attachmentTabId="tab-preview"
        conversationId={42}
        isActive
        {...props}
      />
    </NextIntlClientProvider>
  )
}

async function waitForComposer() {
  await waitFor(
    () => {
      expect(composerHandle.current?.getEditor()).not.toBeNull()
    },
    { timeout: 5000 }
  )
  return composerHandle.current!
}

describe("preview tab composer 4-part suite (real RichComposer + TipTap)", () => {
  beforeEach(() => {
    composerHandle.current = null
    attachmentsCapture.current = null
    uploadMock.fn = vi.fn(async (file: File) => ({
      path: `/uploads/${file.name}`,
      name: file.name,
      size: file.size,
      mimeType: file.type || null,
    }))
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  // Part 1: Enabled & deferred completion + sync insertTreeDropAtPoint
  it("Part 1: deferred upload and sync insertTreeDropAtPoint keep focus strictly programmatic across disconnect", async () => {
    const onFocus = vi.fn()
    const onUserInteraction = vi.fn()
    let resolveUpload!: (v: {
      path: string
      name: string
      size: number
      mimeType: string | null
    }) => void
    uploadMock.fn = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveUpload = resolve
        })
    )

    const { rerender } = renderChatInput({
      status: "connected",
      onFocus,
      onUserInteraction,
    })
    const handle = await waitForComposer()
    await drainRafs()
    onFocus.mockClear()
    onUserInteraction.mockClear()

    // Sync insertTreeDropAtPoint (via handleEditorDrop) while enabled (fallback-to-end works cleanly in jsdom).
    act(() => {
      const treePayload = JSON.stringify({
        rootPath: "/repo",
        relPath: "src/index.ts",
        absPath: "/repo/src/index.ts",
        name: "index.ts",
        kind: "file",
      })
      const drop = new Event("drop", { bubbles: true, cancelable: true })
      Object.defineProperty(drop, "dataTransfer", {
        value: makeDataTransfer({
          [FILE_TREE_DND_MIME]: treePayload,
          "text/plain": "/repo/src/index.ts",
        }),
      })
      Object.defineProperty(drop, "clientX", { value: 10 })
      Object.defineProperty(drop, "clientY", { value: 10 })
      expect(
        attachmentsCapture.current?.handleEditorDrop(
          drop as unknown as DragEvent
        )
      ).toBe(true)
    })
    await drainRafs()
    expect(handle.getText()).toContain("index.ts")
    for (const call of onFocus.mock.calls) {
      expect(call[0]).toBe("programmatic")
    }
    expect(onUserInteraction).not.toHaveBeenCalled()

    // Start deferred upload while enabled, then blur & disconnect before it resolves.
    const file = new File(["hello"], "report.txt", { type: "text/plain" })
    let uploadPromise!: Promise<void>
    act(() => {
      uploadPromise = attachmentsCapture.current!.appendFilesFromInput([file])
    })
    act(() => {
      handle.getEditor()?.commands.blur()
    })
    rerender(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <ChatInput
          status="disconnected"
          promptCapabilities={CAPS_EMBED}
          onSend={vi.fn()}
          onCancel={vi.fn()}
          onFocus={onFocus}
          onUserInteraction={onUserInteraction}
          attachmentTabId="tab-preview"
          conversationId={42}
          isActive
        />
      </NextIntlClientProvider>
    )
    onFocus.mockClear()

    await act(async () => {
      resolveUpload({
        path: "/uploads/report.txt",
        name: "report.txt",
        size: 5,
        mimeType: "text/plain",
      })
      await uploadPromise
    })
    await drainRafs()
    expect(handle.getText()).toContain("report.txt")
    for (const call of onFocus.mock.calls) {
      expect(call[0]).toBe("programmatic")
    }
    expect(onUserInteraction).not.toHaveBeenCalled()
  })

  it("Part 1b: deferred Mod+Shift+V paste resolves after disconnect with programmatic focus", async () => {
    const onFocus = vi.fn()
    const onUserInteraction = vi.fn()
    let resolveReadText!: (value: string) => void
    const originalClipboard = navigator.clipboard
    const originalClipboardEvent = (
      globalThis as unknown as { ClipboardEvent?: typeof Event }
    ).ClipboardEvent
    Object.defineProperty(globalThis, "ClipboardEvent", {
      configurable: true,
      value: class PolyfillClipboardEvent extends Event {
        clipboardData: DataTransfer
        constructor(type: string, init?: { clipboardData?: DataTransfer }) {
          super(type, { bubbles: true, cancelable: true })
          this.clipboardData = init?.clipboardData ?? makeDataTransfer({})
        }
      },
    })
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        readText: vi.fn(
          () =>
            new Promise<string>((resolve) => {
              resolveReadText = resolve
            })
        ),
        writeText: vi.fn(async () => {}),
      },
    })
    try {
      const { rerender } = renderChatInput({
        status: "connected",
        onFocus,
        onUserInteraction,
      })
      const handle = await waitForComposer()
      const editor = handle.getEditor()!
      await drainRafs()
      onFocus.mockClear()
      onUserInteraction.mockClear()

      // Trigger plain paste while enabled/connected.
      const pasteKey = new KeyboardEvent("keydown", {
        key: "V",
        ctrlKey: true,
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      })
      editor.view.dom.dispatchEvent(pasteKey)
      expect(pasteKey.defaultPrevented).toBe(true)

      // Blur and disconnect before clipboard read resolves.
      act(() => {
        editor.commands.blur()
      })
      rerender(
        <NextIntlClientProvider locale="en" messages={enMessages}>
          <ChatInput
            status="disconnected"
            promptCapabilities={CAPS_EMBED}
            onSend={vi.fn()}
            onCancel={vi.fn()}
            onFocus={onFocus}
            onUserInteraction={onUserInteraction}
            attachmentTabId="tab-preview"
            conversationId={42}
            isActive
          />
        </NextIntlClientProvider>
      )
      onFocus.mockClear()
      onUserInteraction.mockClear()

      await act(async () => {
        resolveReadText("pasted after disconnect")
        await Promise.resolve()
        await Promise.resolve()
      })
      await drainRafs()
      expect(handle.getText()).toContain("pasted after disconnect")
      for (const call of onFocus.mock.calls) {
        expect(call[0]).toBe("programmatic")
      }
      expect(onUserInteraction).not.toHaveBeenCalled()
    } finally {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: originalClipboard,
      })
      Object.defineProperty(globalThis, "ClipboardEvent", {
        configurable: true,
        value: originalClipboardEvent,
      })
    }
  })

  it("Part 1c: deferred context Cut deletes only when doc is unchanged across disconnect", async () => {
    const onFocus = vi.fn()
    const onUserInteraction = vi.fn()
    let resolveWrite!: () => void
    const originalClipboard = navigator.clipboard
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        readText: vi.fn(async () => ""),
        writeText: vi.fn(
          () =>
            new Promise<void>((resolve) => {
              resolveWrite = resolve
            })
        ),
      },
    })
    try {
      const { rerender } = renderChatInput({
        status: "connected",
        onFocus,
        onUserInteraction,
      })
      const handle = await waitForComposer()
      const editor = handle.getEditor()!
      await drainRafs()
      act(() => {
        handle.setText("cut-me-text")
        editor.commands.selectAll()
      })
      onFocus.mockClear()
      onUserInteraction.mockClear()

      // Open custom context menu and click Cut.
      fireEvent.contextMenu(editor.view.dom)
      const cutItem = await screen.findByText("Cut")
      fireEvent.click(cutItem)
      await waitFor(() => expect(resolveWrite).toBeTypeOf("function"))

      // Mutate doc before clipboard write settles -> docBefore guard aborts cut!
      rerender(
        <NextIntlClientProvider locale="en" messages={enMessages}>
          <ChatInput
            status="disconnected"
            promptCapabilities={CAPS_EMBED}
            onSend={vi.fn()}
            onCancel={vi.fn()}
            onFocus={onFocus}
            onUserInteraction={onUserInteraction}
            attachmentTabId="tab-preview"
            conversationId={42}
            isActive
          />
        </NextIntlClientProvider>
      )
      act(() => {
        handle.setText("mutated while cutting")
      })
      await act(async () => {
        resolveWrite()
        await Promise.resolve()
        await Promise.resolve()
      })
      await drainRafs()
      expect(handle.getText()).toBe("mutated while cutting")
      expect(onUserInteraction).not.toHaveBeenCalled()
    } finally {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: originalClipboard,
      })
    }
  })

  it("Part 2b: blocks disabled Mod+Shift+V while slash menu or @ mention menu is open", async () => {
    const onUserInteraction = vi.fn()
    renderChatInput({
      status: null,
      onUserInteraction,
      availableCommands: [{ name: "help", description: "Help" }],
    })
    const handle = await waitForComposer()
    const editor = handle.getEditor()!
    await drainRafs()
    act(() => {
      handle.setText("/")
      editor.commands.focus("end")
    })
    await waitFor(() => {
      expect(screen.getByTestId("slash-menu")).toBeInTheDocument()
    })
    onUserInteraction.mockClear()

    const slashPaste = new KeyboardEvent("keydown", {
      key: "V",
      ctrlKey: true,
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    })
    editor.view.dom.dispatchEvent(slashPaste)
    expect(slashPaste.defaultPrevented).toBe(true)
    expect(onUserInteraction).not.toHaveBeenCalled()

    // Also verify standalone real RichComposer blocks Mod+Shift+V with `@` mention menu open.
    cleanup()
    const onPlainPaste = vi.fn(() => false)
    const mentionRef = { current: null as RichComposerHandle | null }
    const { container } = render(
      <RichComposer
        ref={mentionRef}
        plainPasteDisabled
        onPlainPaste={onPlainPaste}
        referenceSearch={async () => [
          {
            kind: "file",
            label: "Files",
            items: [
              {
                reference: {
                  refType: "file",
                  id: "file:///a.ts",
                  label: "a.ts",
                  uri: "file:///a.ts",
                  meta: { fileKind: "file" },
                },
                detail: "src",
              },
            ],
          },
        ]}
      />
    )
    await waitFor(() => expect(mentionRef.current?.getEditor()).not.toBeNull())
    const mentionEd = mentionRef.current!.getEditor()!
    act(() => {
      mentionEd.commands.focus("end")
      mentionEd.commands.insertContent("@a")
    })
    await drainRafs()
    const mentionPaste = new KeyboardEvent("keydown", {
      key: "V",
      ctrlKey: true,
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    })
    mentionEd.view.dom.dispatchEvent(mentionPaste)
    expect(mentionPaste.defaultPrevented).toBe(true)
    expect(onPlainPaste).not.toHaveBeenCalled()
    expect(container.querySelector("[role='textbox']")).not.toBeNull()
  })

  it("Part 3b: ConversationShell forwards focus/interaction, skill replace & handBack stay programmatic, cancelProgrammaticFocus drops queued frame", async () => {
    const onFocus = vi.fn()
    const onUserInteraction = vi.fn()
    const onInjectConsumed = vi.fn()

    const { rerender } = render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <ConversationShell
          status={null}
          promptCapabilities={CAPS_EMBED}
          onFocus={onFocus}
          onUserInteraction={onUserInteraction}
          onSend={vi.fn()}
          onCancel={vi.fn()}
          pendingPermission={null}
          pendingQuestion={null}
          pendingAskQuestion={null}
          pendingPlanApproval={null}
          claudeApiRetry={null}
          onRespondPermission={vi.fn()}
          onAnswerQuestion={vi.fn()}
          onAnswerAskQuestion={vi.fn()}
          onAnswerPlanApproval={vi.fn()}
          attachmentTabId="tab-shell"
          conversationId={42}
          isActive
          injectContent={{
            mode: "replace",
            text: "analyze repo",
          }}
          onInjectConsumed={onInjectConsumed}
        >
          <div data-testid="timeline" />
        </ConversationShell>
      </NextIntlClientProvider>
    )
    const handle = await waitForComposer()
    await drainRafs()
    expect(onInjectConsumed).toHaveBeenCalled()
    expect(handle.getText()).toContain("analyze repo")
    for (const call of onFocus.mock.calls) {
      expect(call[0]).toBe("programmatic")
    }
    expect(onUserInteraction).not.toHaveBeenCalled()

    // HandBack append stays programmatic.
    onFocus.mockClear()
    onInjectConsumed.mockClear()
    rerender(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <ConversationShell
          status={null}
          promptCapabilities={CAPS_EMBED}
          onFocus={onFocus}
          onUserInteraction={onUserInteraction}
          onSend={vi.fn()}
          onCancel={vi.fn()}
          pendingPermission={null}
          pendingQuestion={null}
          pendingAskQuestion={null}
          pendingPlanApproval={null}
          claudeApiRetry={null}
          onRespondPermission={vi.fn()}
          onAnswerQuestion={vi.fn()}
          onAnswerAskQuestion={vi.fn()}
          onAnswerPlanApproval={vi.fn()}
          attachmentTabId="tab-shell"
          conversationId={42}
          isActive
          injectContent={{
            handBack: [{ type: "text", text: "returned draft" }],
          }}
          onInjectConsumed={onInjectConsumed}
        >
          <div data-testid="timeline" />
        </ConversationShell>
      </NextIntlClientProvider>
    )
    await drainRafs()
    expect(handle.getText()).toContain("returned draft")
    for (const call of onFocus.mock.calls) {
      expect(call[0]).toBe("programmatic")
    }
    expect(onUserInteraction).not.toHaveBeenCalled()

    // cancelProgrammaticFocus drops a queued focusProgrammatic frame before it fires.
    act(() => {
      handle.getEditor()?.commands.blur()
    })
    onFocus.mockClear()
    act(() => {
      handle.focusProgrammatic("end")
      handle.cancelProgrammaticFocus()
    })
    await drainRafs()
    expect(onFocus).not.toHaveBeenCalled()
  })

  // Part 2: Disabled cold-preview rejection (Mod+Shift+V, modifier-only, drops, data-tree-drop-composer)
  it("Part 2: blocks disabled Mod+Shift+V, modifier-only keys, DOM drops, and omits data-tree-drop-composer", async () => {
    const onFocus = vi.fn()
    const onUserInteraction = vi.fn()
    const { container, rerender } = renderChatInput({
      status: null,
      onFocus,
      onUserInteraction,
    })
    const handle = await waitForComposer()
    const editor = handle.getEditor()!
    await drainRafs()
    onFocus.mockClear()
    onUserInteraction.mockClear()

    // data-tree-drop-composer omitted while disabled -> resolveFileTreeDropZone returns null.
    const outer = container.querySelector(
      "[data-tree-drop-composer]"
    ) as HTMLElement | null
    expect(outer).toBeNull()
    expect(resolveFileTreeDropZone(editor.view.dom)).toBeNull()

    // Modifier-only keys must NOT flush debounce.
    for (const key of [
      "Shift",
      "Control",
      "Alt",
      "Meta",
      "AltGraph",
      "CapsLock",
      "NumLock",
      "ScrollLock",
    ]) {
      fireEvent.keyDown(editor.view.dom, { key })
    }
    expect(onUserInteraction).not.toHaveBeenCalled()

    // Full physical Mod+Shift+V sequence while disabled: prevented, no mutation, no interaction flush.
    fireEvent.keyDown(editor.view.dom, { key: "Control", ctrlKey: true })
    fireEvent.keyDown(editor.view.dom, {
      key: "Shift",
      ctrlKey: true,
      shiftKey: true,
    })
    const pasteEv = new KeyboardEvent("keydown", {
      key: "V",
      ctrlKey: true,
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    })
    editor.view.dom.dispatchEvent(pasteEv)
    expect(pasteEv.defaultPrevented).toBe(true)
    expect(onUserInteraction).not.toHaveBeenCalled()

    // Disabled DOM drops (tree drop, Files+text/plain, Files+text/uri-list) are consumed without mutation or focus.
    act(() => {
      editor.commands.blur()
    })
    const treePayload = JSON.stringify({
      rootPath: "/repo",
      relPath: "a.ts",
      absPath: "/repo/a.ts",
      name: "a.ts",
      kind: "file",
    })
    for (const dt of [
      makeDataTransfer({
        [FILE_TREE_DND_MIME]: treePayload,
        "text/plain": "/repo/a.ts",
      }),
      makeDataTransfer({ "text/plain": "/repo/b.ts" }, [
        new File(["x"], "b.ts", { type: "text/plain" }),
      ]),
      makeDataTransfer({ "text/uri-list": "file:///repo/c.ts" }, [
        new File(["x"], "c.ts", { type: "text/plain" }),
      ]),
    ]) {
      const drop = new Event("drop", { bubbles: true, cancelable: true })
      Object.defineProperty(drop, "dataTransfer", { value: dt })
      const handled = attachmentsCapture.current!.handleEditorDrop(
        drop as unknown as DragEvent
      )
      expect(handled).toBe(true)
      expect(drop.defaultPrevented).toBe(true)
    }
    expect(handle.getText()).toBe("")
    expect(onUserInteraction).not.toHaveBeenCalled()

    // Ordinary native paste DOES signal user interaction.
    fireEvent.paste(editor.view.dom, {
      clipboardData: makeDataTransfer({ "text/plain": "hello" }),
    })
    expect(onUserInteraction).toHaveBeenCalled()

    // Enabled tab exposes data-tree-drop-composer so desktop drop zone resolves.
    rerender(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <ChatInput
          status="connected"
          promptCapabilities={CAPS_EMBED}
          onSend={vi.fn()}
          onCancel={vi.fn()}
          onFocus={onFocus}
          onUserInteraction={onUserInteraction}
          attachmentTabId="tab-preview"
          conversationId={42}
          isActive
        />
      </NextIntlClientProvider>
    )
    expect(resolveFileTreeDropZone(editor.view.dom)).toEqual({
      kind: "composer",
      tabId: "tab-preview",
    })
  })

  // Part 3: Pending-preview live programmatic & focus isolation
  it("Part 3: window handoffs, injectContent, draft requests, and direct insertFileReferences stay programmatic", async () => {
    const onFocus = vi.fn()
    const onUserInteraction = vi.fn()
    const onInjectConsumed = vi.fn()

    const { rerender } = renderChatInput({
      status: null,
      promptCapabilities: CAPS,
      onFocus,
      onUserInteraction,
      onInjectConsumed,
    })
    const handle = await waitForComposer()
    await drainRafs()
    onFocus.mockClear()
    onUserInteraction.mockClear()

    act(() => {
      emitAttachFileToSession({ tabId: "tab-preview", path: "/repo/foo.ts" })
      emitAttachSessionToSession({
        tabId: "tab-preview",
        conversation: {
          id: 9,
          title: "Previous Chat",
          agent_type: "codex",
          folder_id: 1,
          external_id: "ext-9",
          created_at: "",
          updated_at: "",
          message_count: 1,
          status: "completed",
        } as unknown as DbConversationSummary,
      })
      emitAttachPageToSession({
        tabId: "tab-preview",
        label: "Console",
        text: "page snippet",
        uri: "https://example.test/",
      })
      emitAppendTextToSession({ tabId: "tab-preview", text: "extra" })
      requestComposerDraft(
        { kind: "conversation", conversationId: 42 },
        "drafted text"
      )
      attachmentsCapture.current?.insertFileReferences([
        { name: "direct.ts", uri: "file:///repo/direct.ts" },
      ])
    })
    await drainRafs()

    expect(handle.getText()).toContain("page snippet")
    expect(handle.getText()).toContain("extra")
    expect(handle.getText()).toContain("drafted text")
    expect(handle.getText()).toContain("direct.ts")
    for (const call of onFocus.mock.calls) {
      expect(call[0]).toBe("programmatic")
    }
    expect(onUserInteraction).not.toHaveBeenCalled()

    rerender(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <ChatInput
          status={null}
          promptCapabilities={CAPS}
          onSend={vi.fn()}
          onCancel={vi.fn()}
          onFocus={onFocus}
          onUserInteraction={onUserInteraction}
          attachmentTabId="tab-preview"
          conversationId={42}
          isActive
          injectContent={{ mode: "append", text: "> quoted line" }}
          onInjectConsumed={onInjectConsumed}
        />
      </NextIntlClientProvider>
    )
    await drainRafs()
    expect(onInjectConsumed).toHaveBeenCalled()
    expect(handle.getText()).toContain("> quoted line")
    for (const call of onFocus.mock.calls) {
      expect(call[0]).toBe("programmatic")
    }
    expect(onUserInteraction).not.toHaveBeenCalled()
  })

  // Part 4: Selection.atEnd(tr.doc) without focus & send-before-disabled-guard interaction
  it("Part 4: restoreBlocksIntoEditor(focus: false) lands Selection.atEnd(tr.doc) without focusing and Enter while disabled triggers onUserInteraction", async () => {
    const editor = new Editor({ extensions: buildComposerExtensions() })
    try {
      const blocks: PromptInputBlock[] = [
        { type: "text", text: "A much longer replacement draft message." },
      ]
      restoreBlocksIntoEditor(editor, blocks, undefined, { focus: false })
      expect(editor.state.selection.from).toBe(
        Selection.atEnd(editor.state.doc).from
      )
      expect(editor.state.selection.to).toBe(
        Selection.atEnd(editor.state.doc).to
      )

      restoreBlocksIntoEditor(
        editor,
        [{ type: "text", text: "Appended tail." }],
        undefined,
        { append: true, focus: false }
      )
      expect(editor.state.selection.from).toBe(
        Selection.atEnd(editor.state.doc).from
      )
    } finally {
      editor.destroy()
    }

    const onSend = vi.fn()
    const onUserInteraction = vi.fn()
    renderChatInput({
      status: null,
      onSend,
      onUserInteraction,
    })
    const handle = await waitForComposer()
    await drainRafs()
    onUserInteraction.mockClear()

    // Pressing Enter while disabled calls triggerUserInteraction BEFORE handleSend's disabled return.
    act(() => {
      handle.setText("hello")
    })
    fireEvent.keyDown(handle.getEditor()!.view.dom, { key: "Enter" })
    expect(onUserInteraction).toHaveBeenCalled()
    expect(onSend).not.toHaveBeenCalled()
  })
})
