import { describe, expect, it } from "vitest"

import {
  decideComposerKey,
  type ComposerKeyBindings,
  type SubmitKeyContext,
  type SubmitKeyEvent,
} from "./submit-key"

const plainEnter: SubmitKeyEvent = {
  key: "Enter",
  shiftKey: false,
  altKey: false,
  ctrlKey: false,
  metaKey: false,
  isComposing: false,
  keyCode: 13,
}

const topLevel: SubmitKeyContext = {
  composing: false,
  inCodeBlock: false,
  inList: false,
}

describe("decideComposerKey", () => {
  const DEFAULT: ComposerKeyBindings = {
    submit: "enter",
    newline: "shift+enter",
  }
  const SWAPPED: ComposerKeyBindings = { submit: "mod+enter", newline: "enter" }

  describe("default bindings (enter / shift+enter)", () => {
    it("submits on a plain Enter at the top level", () => {
      expect(decideComposerKey(plainEnter, topLevel, DEFAULT)).toBe("submit")
    })

    it("inserts a newline on Shift+Enter", () => {
      expect(
        decideComposerKey({ ...plainEnter, shiftKey: true }, topLevel, DEFAULT)
      ).toBe("newline")
    })

    it("keeps the editor default for a bare Enter in a code block", () => {
      expect(
        decideComposerKey(
          plainEnter,
          { ...topLevel, inCodeBlock: true },
          DEFAULT
        )
      ).toBeNull()
    })

    it("keeps the editor default for a bare Enter in a list", () => {
      expect(
        decideComposerKey(plainEnter, { ...topLevel, inList: true }, DEFAULT)
      ).toBeNull()
    })

    it.each([
      ["non-Enter", { key: "a" }],
      ["Alt+Enter", { altKey: true }],
      ["Ctrl+Enter", { ctrlKey: true }],
      ["Meta+Enter", { metaKey: true }],
    ] as const)("leaves %s alone when unbound", (_, keys) => {
      expect(
        decideComposerKey({ ...plainEnter, ...keys }, topLevel, DEFAULT)
      ).toBeNull()
    })

    it.each([
      ["isComposing", { ...plainEnter, isComposing: true }, topLevel],
      ["keyCode 229", { ...plainEnter, keyCode: 229 }, topLevel],
      ["view.composing", plainEnter, { ...topLevel, composing: true }],
    ] as const)("never acts mid-composition (%s)", (_n, event, context) => {
      expect(decideComposerKey(event, context, DEFAULT)).toBeNull()
    })
  })

  describe("swapped bindings (mod+enter submits, enter = newline)", () => {
    it.each([
      ["meta", { metaKey: true }],
      ["ctrl", { ctrlKey: true }],
    ])("submits on %s+Enter", (_n, mod) => {
      expect(
        decideComposerKey({ ...plainEnter, ...mod }, topLevel, SWAPPED)
      ).toBe("submit")
    })

    it("treats a plain Enter as a newline", () => {
      expect(decideComposerKey(plainEnter, topLevel, SWAPPED)).toBe("newline")
    })

    it("still keeps the structural default for a bare Enter in a list", () => {
      expect(
        decideComposerKey(plainEnter, { ...topLevel, inList: true }, SWAPPED)
      ).toBeNull()
    })

    it("submits on Mod+Enter even inside a code block (not a bare Enter)", () => {
      expect(
        decideComposerKey(
          { ...plainEnter, metaKey: true },
          { ...topLevel, inCodeBlock: true },
          SWAPPED
        )
      ).toBe("submit")
    })
  })

  it("prefers submit over newline when both bindings match", () => {
    expect(
      decideComposerKey(plainEnter, topLevel, {
        submit: "enter",
        newline: "enter",
      })
    ).toBe("submit")
  })
})
