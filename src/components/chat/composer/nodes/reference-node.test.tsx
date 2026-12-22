import { generateJSON, type Editor, type JSONContent } from "@tiptap/core"
import { TextSelection } from "@tiptap/pm/state"
import { act, render, waitFor } from "@testing-library/react"
import { createRef } from "react"
import { describe, expect, it, vi } from "vitest"

import { buildComposerExtensions } from "../editor-config"
import { RichComposer, type RichComposerHandle } from "../rich-composer"
import { serializeDocToText } from "../to-prompt-blocks"
import type { ReferenceAttrs } from "../types"

async function mountEditor() {
  const ref = createRef<RichComposerHandle>()
  const result = render(<RichComposer ref={ref} />)
  // Generous timeout: editor construction can be slow under parallel worker
  // CPU contention.
  await waitFor(() => expect(ref.current?.getEditor()).not.toBeNull(), {
    timeout: 5000,
  })
  return { ref, ...result }
}

function editorOf(ref: React.RefObject<RichComposerHandle | null>): Editor {
  const editor = ref.current?.getEditor()
  if (!editor) throw new Error("editor not mounted")
  return editor
}

function findReference(doc: JSONContent): JSONContent | undefined {
  if (doc.type === "reference") return doc
  for (const child of doc.content ?? []) {
    const found = findReference(child)
    if (found) return found
  }
  return undefined
}

const fileRef: ReferenceAttrs = {
  refType: "file",
  id: "src/app.ts",
  label: "app.ts",
  uri: "file:///repo/src/app.ts",
  meta: { fileKind: "file" },
}
const agentRef: ReferenceAttrs = {
  refType: "agent",
  id: "claude_code",
  label: "Claude Code",
  uri: null,
  meta: { agentType: "claude_code" },
}
const sessionRef: ReferenceAttrs = {
  refType: "session",
  id: "123",
  label: "Login refactor",
  uri: "codeg://session/123",
  meta: { agentType: "codex", status: "in_progress" },
}
const commitRef: ReferenceAttrs = {
  refType: "commit",
  id: "abc1234def",
  label: "abc1234",
  uri: "codeg://commit/repo@abc1234def",
  meta: { message: "fix login", shortHash: "abc1234" },
}
const skillRef: ReferenceAttrs = {
  refType: "skill",
  id: "code-review",
  label: "code-review",
  uri: null,
  meta: { scope: "project" },
}

describe("Reference node", () => {
  it("inserts a reference node carrying the given attrs", async () => {
    const { ref } = await mountEditor()
    const editor = editorOf(ref)
    act(() => {
      editor.commands.insertReference(fileRef)
    })
    const node = findReference(editor.getJSON())
    expect(node).toBeDefined()
    expect(node?.attrs).toMatchObject({
      refType: "file",
      id: "src/app.ts",
      label: "app.ts",
      uri: "file:///repo/src/app.ts",
    })
  })

  it.each([
    ["file", fileRef, "[app.ts](file:///repo/src/app.ts)"],
    ["agent", agentRef, "@Claude Code"],
    ["session", sessionRef, "[Login refactor](codeg://session/123)"],
    ["commit", commitRef, "[abc1234](codeg://commit/repo@abc1234def)"],
    ["skill", skillRef, "/code-review"],
  ])(
    "serializes a %s reference to its inline token",
    async (_n, attrs, expected) => {
      const { ref, unmount } = await mountEditor()
      const editor = editorOf(ref)
      act(() => {
        editor.commands.insertReference(attrs as ReferenceAttrs)
      })
      expect(serializeDocToText(editor.state.doc)).toContain(expected as string)
      unmount()
    }
  )

  it("renders a badge with an icon and label in the editor DOM", async () => {
    const { ref, container } = await mountEditor()
    const editor = editorOf(ref)
    act(() => {
      editor.commands.insertReference(agentRef)
    })
    const badge = await waitFor(
      () => {
        const el = container.querySelector(
          '[data-reference-badge][data-ref-type="agent"]'
        )
        expect(el).not.toBeNull()
        return el as HTMLElement
      },
      { timeout: 5000 }
    )
    expect(badge.textContent).toContain("Claude Code")
    expect(badge.querySelector("svg")).not.toBeNull()
    // The inline atom exposes a *computed* accessible name via role="img" +
    // aria-label (a bare span's aria-label would be unreliable); the decorative
    // icon collapses into that single name.
    expect(badge).toHaveAttribute("role", "img")
    expect(badge).toHaveAccessibleName("agent: Claude Code")
  })

  it("deletes a just-inserted badge on one Backspace", async () => {
    const { ref, container } = await mountEditor()
    const editor = editorOf(ref)
    // How every insertion path leaves it: badge, separating space, caret after
    // both (see `insertFileReferences`).
    act(() => {
      editor.chain().focus().insertReference(fileRef).insertContent(" ").run()
    })
    await waitFor(() =>
      expect(container.querySelector("[data-reference-badge]")).not.toBeNull()
    )

    // Through the keymap, not the command: a shortcut the editor never receives
    // is the bug this guards.
    act(() => {
      editor.view.dom.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Backspace",
          keyCode: 8,
          bubbles: true,
          cancelable: true,
        })
      )
    })

    expect(findReference(editor.getJSON())).toBeUndefined()
    expect(ref.current?.isEmpty()).toBe(true)
  })

  it("steps across a badge with ArrowLeft/ArrowRight and keeps it when typing Space before it", async () => {
    const { ref } = await mountEditor()
    const editor = editorOf(ref)
    act(() => {
      editor.chain().focus().insertReference(fileRef).insertContent(" ").run()
      editor.commands.setTextSelection(2)
    })

    act(() => {
      editor.view.dom.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "ArrowLeft",
          keyCode: 37,
          bubbles: true,
          cancelable: true,
        })
      )
    })

    expect(editor.state.selection).toBeInstanceOf(TextSelection)
    expect(editor.state.selection.empty).toBe(true)
    expect(editor.state.selection.from).toBe(1)

    act(() => {
      editor.view.dispatch(editor.state.tr.insertText(" "))
    })

    expect(findReference(editor.getJSON())).toBeDefined()
    expect(serializeDocToText(editor.state.doc)).toBe(
      " [app.ts](file:///repo/src/app.ts) "
    )

    act(() => {
      editor.commands.setTextSelection(2)
      editor.view.dom.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "ArrowRight",
          keyCode: 39,
          bubbles: true,
          cancelable: true,
        })
      )
    })

    expect(editor.state.selection).toBeInstanceOf(TextSelection)
    expect(editor.state.selection.empty).toBe(true)
    expect(editor.state.selection.from).toBe(3)
  })

  it("places a TextSelection before/after the badge on click and keeps it when typing Space", async () => {
    const { ref, container } = await mountEditor()
    const editor = editorOf(ref)
    act(() => {
      editor.chain().focus().insertReference(fileRef).insertContent(" ").run()
    })
    const badge = await waitFor(
      () => {
        const el = container.querySelector("[data-reference-badge]")
        expect(el).not.toBeNull()
        return el as HTMLElement
      },
      { timeout: 5000 }
    )
    const nodeDom = editor.view.nodeDOM(1) as HTMLElement
    expect(nodeDom).not.toBeNull()

    const posSpy = vi
      .spyOn(editor.view, "posAtCoords")
      .mockReturnValue({ pos: 1, inside: 1 })
    const rectSpy = vi.spyOn(nodeDom, "getBoundingClientRect").mockReturnValue({
      left: 100,
      right: 160,
      width: 60,
      top: 0,
      bottom: 20,
      height: 20,
      x: 100,
      y: 0,
      toJSON: () => ({}),
    } as DOMRect)

    const clickBadge = (init: MouseEventInit) => {
      act(() => {
        badge.dispatchEvent(
          new MouseEvent("mousedown", {
            bubbles: true,
            cancelable: true,
            button: 0,
            clientY: 10,
            ...init,
          })
        )
        badge.dispatchEvent(
          new MouseEvent("mouseup", {
            bubbles: true,
            cancelable: true,
            button: 0,
            clientY: 10,
            ...init,
          })
        )
      })
    }

    try {
      // LTR left half -> before badge (pos 1), Space preserves the badge.
      clickBadge({ clientX: 110, clientY: 10 })
      expect(editor.state.selection).toBeInstanceOf(TextSelection)
      expect(editor.state.selection.empty).toBe(true)
      expect(editor.state.selection.from).toBe(1)

      act(() => {
        editor.view.dispatch(editor.state.tr.insertText(" "))
      })
      expect(findReference(editor.getJSON())).toBeDefined()
      expect(serializeDocToText(editor.state.doc)).toBe(
        " [app.ts](file:///repo/src/app.ts) "
      )

      // Undo the inserted space so nodePos returns to 1 for remaining checks.
      act(() => {
        editor.commands.deleteRange({ from: 1, to: 2 })
      })

      // LTR right half -> after badge (pos 2).
      clickBadge({ clientX: 150, clientY: 30 })
      expect(editor.state.selection).toBeInstanceOf(TextSelection)
      expect(editor.state.selection.empty).toBe(true)
      expect(editor.state.selection.from).toBe(2)

      // RTL mirrors the side mapping (separate coords avoid double-click grouping).
      nodeDom.style.direction = "rtl"
      clickBadge({ clientX: 150, clientY: 50 })
      expect(editor.state.selection).toBeInstanceOf(TextSelection)
      expect(editor.state.selection.from).toBe(1)

      clickBadge({ clientX: 110, clientY: 70 })
      expect(editor.state.selection).toBeInstanceOf(TextSelection)
      expect(editor.state.selection.from).toBe(2)
      nodeDom.style.direction = ""

      // Modifier clicks, non-left clicks, and read-only editors do not hijack.
      act(() => {
        editor.commands.setTextSelection(3)
      })
      clickBadge({ clientX: 110, clientY: 90, shiftKey: true })
      expect(editor.state.selection.from).toBe(3)

      clickBadge({ clientX: 110, clientY: 110, button: 2 })
      expect(editor.state.selection.from).toBe(3)

      act(() => {
        editor.setEditable(false)
      })
      clickBadge({ clientX: 110, clientY: 130 })
      expect(editor.state.selection.from).toBe(3)
    } finally {
      posSpy.mockRestore()
      rectSpy.mockRestore()
    }
  })

  it("supports Backspace, Delete, and Shift+ArrowLeft around a non-selectable badge", async () => {
    const { ref } = await mountEditor()
    const editor = editorOf(ref)

    // Backspace directly after [badge]| deletes the badge.
    act(() => {
      editor.chain().focus().insertReference(fileRef).run()
      editor.view.dom.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Backspace",
          keyCode: 8,
          bubbles: true,
          cancelable: true,
        })
      )
    })
    expect(findReference(editor.getJSON())).toBeUndefined()

    // Delete directly before |[badge] deletes the badge.
    act(() => {
      editor.chain().focus().insertReference(fileRef).setTextSelection(1).run()
      editor.view.dom.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Delete",
          keyCode: 46,
          bubbles: true,
          cancelable: true,
        })
      )
    })
    expect(findReference(editor.getJSON())).toBeUndefined()

    // Shift+ArrowLeft from [badge]| selects across the badge.
    act(() => {
      editor.chain().focus().insertReference(fileRef).setTextSelection(2).run()
      editor.view.dom.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "ArrowLeft",
          keyCode: 37,
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        })
      )
    })
    expect(editor.state.selection.from).toBe(1)
    expect(editor.state.selection.to).toBe(2)
  })

  it("round-trips through HTML (renderHTML → parseHTML)", async () => {
    const { ref } = await mountEditor()
    const editor = editorOf(ref)
    act(() => {
      editor.commands.insertReference(commitRef)
    })
    const html = editor.getHTML()
    expect(html).toContain("data-reference")

    // Re-parse the serialized HTML through the schema (copy/paste path).
    const json = generateJSON(html, buildComposerExtensions())
    const node = findReference(json)
    expect(node?.attrs).toMatchObject({
      refType: "commit",
      id: "abc1234def",
      uri: "codeg://commit/repo@abc1234def",
    })
    expect(node?.attrs?.meta).toMatchObject({ shortHash: "abc1234" })
  })

  it("keeps an assistant reference through copy and paste", () => {
    const html =
      '<p><span data-reference data-ref-type="assistant" ' +
      'data-ref-id="3" data-label="Reviewer" ' +
      'data-uri="codeg://assistant/3" ' +
      'data-meta="{&quot;assistantId&quot;:3}"></span></p>'
    const node = findReference(generateJSON(html, buildComposerExtensions()))
    expect(node?.attrs).toMatchObject({
      refType: "assistant",
      id: "3",
      label: "Reviewer",
      uri: "codeg://assistant/3",
      meta: { assistantId: 3 },
    })
  })

  describe("untrusted HTML parse hardening", () => {
    it("drops a reference uri with a disallowed scheme", () => {
      const html =
        '<p><span data-reference data-ref-type="file" ' +
        'data-ref-id="x" data-label="x" ' +
        'data-uri="javascript:alert(1)"></span></p>'
      const node = findReference(generateJSON(html, buildComposerExtensions()))
      expect(node).toBeDefined()
      expect(node?.attrs?.uri).toBeNull()
    })

    it("keeps an allowed file:// uri", () => {
      const html =
        '<p><span data-reference data-ref-type="file" ' +
        'data-ref-id="x" data-label="x" data-uri="file:///repo/x.ts"></span></p>'
      const node = findReference(generateJSON(html, buildComposerExtensions()))
      expect(node?.attrs?.uri).toBe("file:///repo/x.ts")
    })

    it("coerces an unknown ref type to file", () => {
      const html =
        '<p><span data-reference data-ref-type="bogus" ' +
        'data-ref-id="x" data-label="x"></span></p>'
      const node = findReference(generateJSON(html, buildComposerExtensions()))
      expect(node?.attrs?.refType).toBe("file")
    })
  })
})
