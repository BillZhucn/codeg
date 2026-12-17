import katex from "katex"
import { afterEach, describe, expect, it } from "vitest"

import {
  extractKatexSelectionText,
  extractSelectionText,
} from "./selection-text"

function renderMath(tex: string, displayMode = false): string {
  return katex.renderToString(tex, { throwOnError: false, displayMode })
}

describe("selection-text", () => {
  const mounted: HTMLElement[] = []

  function mountHtml(html: string): HTMLElement {
    const root = document.createElement("div")
    root.innerHTML = html
    document.body.appendChild(root)
    mounted.push(root)
    return root
  }

  afterEach(() => {
    for (const el of mounted.splice(0)) {
      el.remove()
    }
  })

  it("extracts inline KaTeX formulas seamlessly inside prose", () => {
    const root = mountHtml(
      `<p>全局复标量漂移（${renderMath("\\alpha^*")} 拟合），与 ${renderMath("\\rho")} 无关</p>`
    )
    const range = document.createRange()
    range.selectNodeContents(root)

    expect(extractKatexSelectionText(range)).toBe(
      "全局复标量漂移（$\\alpha^*$ 拟合），与 $\\rho$ 无关"
    )
  })

  it("expands partial selections inside .katex-html to the full TeX formula", () => {
    const root = mountHtml(`<p>prefix ${renderMath("\\alpha^*")} suffix</p>`)
    const htmlGlyph = root.querySelector(".katex-html .mord.mathnormal")
    expect(htmlGlyph?.firstChild).not.toBeNull()

    const range = document.createRange()
    range.setStart(htmlGlyph!.firstChild!, 0)
    range.setEndAfter(root.querySelector("p")!.lastChild!)

    expect(extractKatexSelectionText(range)).toBe("$\\alpha^*$ suffix")
  })

  it("emits display math blocks as $$...$$ separated by blank lines", () => {
    const root = mountHtml(
      `<p>Before</p>${renderMath("\\|E_1 - E_2\\|_2^2", true)}<p>After</p>`
    )
    const range = document.createRange()
    range.selectNodeContents(root)

    expect(extractKatexSelectionText(range)).toBe(
      "Before\n\n$$\\|E_1 - E_2\\|_2^2$$\n\nAfter"
    )
  })

  it("collapses rehype list formatting whitespace without extra blank lines", () => {
    const root = mountHtml(
      `<ul>\n  <li><p>first ${renderMath("\\alpha")}</p></li>\n  <li><p>second ${renderMath("\\beta")}</p></li>\n</ul>`
    )
    const range = document.createRange()
    range.selectNodeContents(root)

    expect(extractKatexSelectionText(range)).toBe(
      "first $\\alpha$\nsecond $\\beta$"
    )
  })

  it("preserves preformatted code indentation and newlines alongside math", () => {
    const root = mountHtml(
      `<pre><code>  line 1\n    line 2</code></pre><p>${renderMath("x^2")}</p>`
    )
    const range = document.createRange()
    range.selectNodeContents(root)

    expect(extractKatexSelectionText(range)).toBe(
      "  line 1\n    line 2\n\n$x^2$"
    )
  })

  it("preserves block-rendered tokenized code lines (including empty lines) alongside math", () => {
    const root = mountHtml(
      `<pre><code><span class="block"><span>const a = 1</span></span><span class="block">\n</span><span class="block"><span>  const b = 2</span></span></code></pre><p>${renderMath("x^2")}</p>`
    )
    const range = document.createRange()
    range.selectNodeContents(root)

    expect(extractKatexSelectionText(range)).toBe(
      "const a = 1\n\n  const b = 2\n\n$x^2$"
    )
  })

  it("retains soft-break whitespace between inline elements around KaTeX formulas", () => {
    const root = mountHtml(
      `<p><strong>Use</strong>\n${renderMath("x")}\n<em>now</em></p>`
    )
    const range = document.createRange()
    range.selectNodeContents(root)

    expect(extractKatexSelectionText(range)).toBe("Use $x$ now")
  })

  it("separates table cells by tabs and rows by newlines", () => {
    const root = mountHtml(
      `<table><thead>\n<tr><th>Name</th>\n<th>Value</th></tr>\n</thead><tbody>\n<tr><td>err</td>\n<td>${renderMath("0.50\\text{ THz}")}</td></tr>\n</tbody></table>`
    )
    const range = document.createRange()
    range.selectNodeContents(root)

    expect(extractKatexSelectionText(range)).toBe(
      "Name\tValue\nerr\t$0.50\\text{ THz}$"
    )
  })

  it("separates cells by tab when selecting across td nodes inside a single tr", () => {
    const root = mountHtml(
      `<table><tbody><tr><td id="c1">cell1</td><td id="c2">${renderMath("\\alpha")}</td></tr></tbody></table>`
    )
    const range = document.createRange()
    range.setStart(root.querySelector("#c1")!.firstChild!, 0)
    range.setEndAfter(root.querySelector("#c2")!.lastChild!)

    expect(extractKatexSelectionText(range)).toBe("cell1\t$\\alpha$")
  })

  it("strips zero-width math fence pads from KaTeX annotations", () => {
    const root = mountHtml(`<p>x ${renderMath("\\alpha^*")} y</p>`)
    const annotation = root.querySelector("annotation")!
    annotation.textContent = "\u200B\\alpha^*\u200B"

    const range = document.createRange()
    range.selectNodeContents(root)

    expect(extractKatexSelectionText(range)).toBe("x $\\alpha^*$ y")
  })

  it("falls back to selection.toString() for plain prose, mock ranges, or outside-formula selections", () => {
    const plainRoot = mountHtml("<p>plain text only</p>")
    const plainRange = document.createRange()
    plainRange.selectNodeContents(plainRoot)
    expect(extractKatexSelectionText(plainRange)).toBeNull()
    const fakeSelection = {
      toString: () => "native selection",
    } as unknown as Selection
    expect(extractSelectionText(fakeSelection, plainRange)).toBe(
      "native selection"
    )

    // Mock range without cloneContents
    const mockRange = {
      commonAncestorContainer: plainRoot,
    } as unknown as Range
    expect(extractKatexSelectionText(mockRange)).toBeNull()
    expect(extractSelectionText(fakeSelection, mockRange)).toBe(
      "native selection"
    )

    // Selection inside a container that also has a .katex sibling outside the range
    const mixedRoot = mountHtml(
      `<div><span id="plain">pure prose</span><span>${renderMath("\\gamma")}</span></div>`
    )
    const subRange = document.createRange()
    subRange.selectNodeContents(mixedRoot.querySelector("#plain")!)
    expect(extractKatexSelectionText(subRange)).toBeNull()
    expect(extractSelectionText(fakeSelection, subRange)).toBe(
      "native selection"
    )
  })
})
