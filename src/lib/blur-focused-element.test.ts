import { describe, expect, it, vi } from "vitest"

import {
  blurActiveElement,
  blurFocusedDescendant,
  isEditableElement,
} from "./blur-focused-element"

describe("isEditableElement", () => {
  it("recognizes text inputs, textareas, selects, and contenteditable nodes", () => {
    const text = document.createElement("input")
    const textarea = document.createElement("textarea")
    const select = document.createElement("select")
    const editable = document.createElement("div")
    editable.contentEditable = "true"

    expect(isEditableElement(text)).toBe(true)
    expect(isEditableElement(textarea)).toBe(true)
    expect(isEditableElement(select)).toBe(true)
    expect(isEditableElement(editable)).toBe(true)
  })

  it("ignores buttons, non-text inputs, and plain elements", () => {
    const button = document.createElement("button")
    const checkbox = document.createElement("input")
    checkbox.type = "checkbox"
    const submit = document.createElement("input")
    submit.type = "submit"

    expect(isEditableElement(null)).toBe(false)
    expect(isEditableElement(button)).toBe(false)
    expect(isEditableElement(checkbox)).toBe(false)
    expect(isEditableElement(submit)).toBe(false)
  })
})

describe("blurFocusedDescendant", () => {
  it("blurs an active element inside the container and leaves siblings untouched", () => {
    const host = document.createElement("div")
    const inside = document.createElement("input")
    const outside = document.createElement("input")
    host.appendChild(inside)
    document.body.append(host, outside)

    try {
      outside.focus()
      const outsideBlur = vi.spyOn(outside, "blur")
      expect(blurFocusedDescendant(host)).toBe(false)
      expect(outsideBlur).not.toHaveBeenCalled()

      inside.focus()
      expect(document.activeElement).toBe(inside)
      expect(blurFocusedDescendant(host)).toBe(true)
      expect(document.activeElement).not.toBe(inside)
    } finally {
      host.remove()
      outside.remove()
    }
  })
})

describe("blurActiveElement", () => {
  it("blurs the active element when focus is not on document.body", () => {
    const input = document.createElement("input")
    document.body.appendChild(input)
    try {
      expect(blurActiveElement()).toBe(false)
      input.focus()
      expect(document.activeElement).toBe(input)
      expect(blurActiveElement()).toBe(true)
      expect(document.activeElement).not.toBe(input)
    } finally {
      input.remove()
    }
  })
})
