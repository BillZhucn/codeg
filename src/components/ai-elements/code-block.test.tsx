import type { ReactNode } from "react"
import type { ThemedToken, TokensResult } from "shiki"
import { render, screen } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"

vi.mock("@/lib/code-highlighter", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/code-highlighter")>()
  return {
    ...actual,
    getCachedHighlightedCode: vi.fn(() => null),
    subscribeHighlightedCode: vi.fn(() => () => {}),
  }
})

vi.mock("@/components/ui/scroll-area", () => ({
  ScrollArea: ({
    children,
    x,
    y,
  }: {
    children: ReactNode
    x?: string
    y?: string
  }) => (
    <div data-testid="code-block-scroll-area" data-x={x} data-y={y}>
      {children}
    </div>
  ),
}))

import { getCachedHighlightedCode } from "@/lib/code-highlighter"
import { CodeBlock, TokenSpan, mergeLineTokens } from "./code-block"

const mockedGetCached = vi.mocked(getCachedHighlightedCode)

afterEach(() => {
  mockedGetCached.mockReset()
  mockedGetCached.mockReturnValue(null)
})

describe("CodeBlock", () => {
  it("uses horizontal ScrollArea and default padding/size when wrapLines is false", () => {
    const { container } = render(<CodeBlock code="echo hi" language="bash" />)

    const scrollArea = screen.getByTestId("code-block-scroll-area")
    expect(scrollArea).toHaveAttribute("data-x", "scroll")
    expect(scrollArea).toHaveAttribute("data-y", "hidden")

    const pre = container.querySelector("pre")!
    expect(pre).toHaveClass("p-4", "text-sm")
    expect(pre).not.toHaveClass("whitespace-pre-wrap")
    expect(pre).not.toHaveClass("[overflow-wrap:anywhere]")
    expect(pre).toHaveAttribute("dir", "ltr")

    const code = pre.querySelector("code")!
    expect(code).toHaveClass("font-mono")
    expect(code).not.toHaveClass("text-sm")

    const root = container.querySelector('[data-language="bash"]')!
    expect(root).not.toHaveAttribute("wraplines")
    expect(root).not.toHaveAttribute("preclassname")
  })

  it("bypasses ScrollArea, wraps lines, and applies preClassName when wrapLines is true", () => {
    const longCommand =
      '& "D:\\FVN\\Lustful Desires\\python.exe" "D:\\FVN\\Lustful Desires\\qa_verify.py"'
    const { container, rerender } = render(
      <CodeBlock code={longCommand} language="bash" />
    )

    expect(screen.getByTestId("code-block-scroll-area")).toBeInTheDocument()

    rerender(
      <CodeBlock
        code={longCommand}
        language="bash"
        preClassName="px-3 py-2.5 text-xs leading-relaxed"
        wrapLines
      />
    )

    expect(screen.queryByTestId("code-block-scroll-area")).toBeNull()

    const pre = container.querySelector("pre")!
    expect(pre).toHaveTextContent(longCommand)
    expect(pre).toHaveClass(
      "whitespace-pre-wrap",
      "[overflow-wrap:anywhere]",
      "px-3",
      "py-2.5",
      "text-xs",
      "leading-relaxed"
    )
    expect(pre).toHaveAttribute("dir", "ltr")

    const code = pre.querySelector("code")!
    expect(code).toHaveClass("font-mono")
    expect(code).not.toHaveClass("text-sm")

    const root = container.querySelector('[data-language="bash"]')!
    expect(root).not.toHaveAttribute("wraplines")
    expect(root).not.toHaveAttribute("preclassname")
  })
})

describe("mergeLineTokens", () => {
  it("merges adjacent tokens with identical styles without mutating inputs", () => {
    const first: ThemedToken = {
      content: "const ",
      offset: 0,
      color: "#d73a49",
      htmlStyle: { "--shiki-dark": "#f97583" },
    }
    const second: ThemedToken = {
      content: "x",
      offset: 6,
      color: "#d73a49",
      htmlStyle: { "--shiki-dark": "#f97583" },
    }
    const third: ThemedToken = {
      content: " = ",
      offset: 7,
      color: "#d73a49",
      htmlStyle: { "--shiki-dark": "#f97583" },
    }

    const merged = mergeLineTokens([first, second, third])
    expect(merged).toHaveLength(1)
    expect(merged[0]?.content).toBe("const x = ")
    expect(first.content).toBe("const ")
  })

  it("preserves separate tokens when htmlStyle dark theme variables or other style fields differ", () => {
    const tokens: ThemedToken[] = [
      {
        content: "alpha",
        offset: 0,
        color: "#24292e",
        htmlStyle: { "--shiki-dark": "#e1e4e8" },
      },
      {
        content: "beta",
        offset: 5,
        color: "#24292e",
        htmlStyle: { "--shiki-dark": "#79b8ff" },
      },
      {
        content: "gamma",
        offset: 9,
        color: "#24292e",
        htmlStyle: { "--shiki-dark": "#79b8ff", "--shiki-dark-bg": "#111" },
      },
      {
        content: "delta",
        offset: 14,
        color: "#24292e",
        fontStyle: 1,
        htmlStyle: { "--shiki-dark": "#79b8ff", "--shiki-dark-bg": "#111" },
      },
      {
        content: "epsilon",
        offset: 19,
        color: "#24292e",
        bgColor: "#fffae0",
        fontStyle: 1,
        htmlStyle: { "--shiki-dark": "#79b8ff", "--shiki-dark-bg": "#111" },
      },
    ]

    const merged = mergeLineTokens(tokens)
    expect(merged).toHaveLength(5)
    expect(merged.map((t) => t.content)).toEqual([
      "alpha",
      "beta",
      "gamma",
      "delta",
      "epsilon",
    ])
  })

  it("treats undefined and empty htmlStyle identically", () => {
    const merged = mergeLineTokens([
      { content: "a", offset: 0, color: "inherit", htmlStyle: undefined },
      { content: "b", offset: 1, color: "inherit", htmlStyle: {} },
    ])
    expect(merged).toHaveLength(1)
    expect(merged[0]?.content).toBe("ab")
  })
})

describe("CodeBlock DOM optimizations", () => {
  it("renders unstyled fallback tokens directly as text nodes without inner TokenSpan wrappers", () => {
    const { container } = render(
      <CodeBlock code={"line one\nline two"} language="bash" />
    )

    const code = container.querySelector("code")!
    const lineSpans = code.querySelectorAll(":scope > span")
    expect(lineSpans).toHaveLength(2)
    expect(code.querySelectorAll("span > span")).toHaveLength(0)
    expect(lineSpans[0]).toHaveTextContent("line one")
    expect(lineSpans[1]).toHaveTextContent("line two")
  })

  it("merges adjacent same-style tokens and renders unstyled tokens as text while preserving differing dark styles", () => {
    const cached: TokensResult = {
      fg: "#24292e",
      bg: "#ffffff",
      tokens: [
        [
          { content: " ", offset: 0, color: "inherit" },
          { content: " ", offset: 1, color: undefined },
          {
            content: "let",
            offset: 2,
            color: "#d73a49",
            htmlStyle: { "--shiki-dark": "#f97583" },
          },
          {
            content: " ",
            offset: 5,
            color: "#d73a49",
            htmlStyle: { "--shiki-dark": "#f97583" },
          },
          {
            content: "a",
            offset: 6,
            color: "#24292e",
            htmlStyle: { "--shiki-dark": "#e1e4e8" },
          },
          {
            content: "b",
            offset: 7,
            color: "#24292e",
            htmlStyle: { "--shiki-dark": "#79b8ff" },
          },
        ],
      ],
    }
    mockedGetCached.mockReturnValue(cached)

    const { container } = render(<CodeBlock code="  let ab" language="ts" />)
    const lineSpan = container.querySelector("code > span")!
    const innerSpans = lineSpan.querySelectorAll(":scope > span")

    // Unstyled " " + " " render as text nodes (0 inner spans),
    // "let" + " " merge into 1 span, "a" and "b" stay 2 spans due to differing --shiki-dark.
    expect(innerSpans).toHaveLength(3)
    expect(innerSpans[0]?.textContent).toBe("let ")
    expect(innerSpans[1]?.textContent).toBe("a")
    expect(innerSpans[2]?.textContent).toBe("b")
    expect(lineSpan.textContent).toBe("  let ab")
  })

  it("does not chunk code blocks with 200 or fewer lines", () => {
    const code200 = Array.from({ length: 200 }, (_, i) => `line ${i + 1}`).join(
      "\n"
    )
    const { container } = render(
      <CodeBlock code={code200} language="bash" showLineNumbers />
    )

    const code = container.querySelector("code")!
    const directChildren = Array.from(code.children)
    expect(directChildren).toHaveLength(200)
    expect(code.querySelector("div")).toBeNull()
  })

  it("chunks code blocks over 200 lines into <span class='block'> with contentVisibility and counterReset", () => {
    const code230 = Array.from({ length: 230 }, (_, i) => `line ${i + 1}`).join(
      "\n"
    )
    const { container, rerender } = render(
      <CodeBlock code={code230} language="bash" showLineNumbers />
    )

    const code = container.querySelector("code")!
    expect(code.querySelector("div")).toBeNull()

    const chunks = Array.from(code.children) as HTMLElement[]
    expect(chunks).toHaveLength(5)
    expect(chunks.map((c) => c.tagName)).toEqual([
      "SPAN",
      "SPAN",
      "SPAN",
      "SPAN",
      "SPAN",
    ])

    expect(chunks[0]!.children).toHaveLength(50)
    expect(chunks[3]!.children).toHaveLength(50)
    expect(chunks[4]!.children).toHaveLength(30)

    chunks.forEach((chunk, index) => {
      expect(chunk).toHaveClass("block")
      const styleAttr = chunk.getAttribute("style") ?? ""
      expect(styleAttr).toContain("content-visibility: auto")
      expect(styleAttr).toContain("contain-intrinsic-size:")
      expect(styleAttr).toContain(`counter-reset: line ${index * 50}`)
    })

    rerender(
      <CodeBlock code={code230} language="bash" showLineNumbers={false} />
    )

    const chunksNoNums = Array.from(
      container.querySelector("code")!.children
    ) as HTMLElement[]
    expect(chunksNoNums).toHaveLength(5)
    chunksNoNums.forEach((chunk) => {
      const styleAttr = chunk.getAttribute("style") ?? ""
      expect(styleAttr).toContain("content-visibility: auto")
      expect(styleAttr).not.toContain("counter-reset")
    })
  })
})

describe("TokenSpan export compatibility", () => {
  it("renders a single ThemedToken with light and dark styling", () => {
    const token: ThemedToken = {
      content: "export",
      offset: 0,
      color: "#d73a49",
      fontStyle: 2,
      htmlStyle: { "--shiki-dark": "#f97583" },
    }
    const { container } = render(<TokenSpan token={token} />)
    const span = container.querySelector("span")!
    expect(span).toHaveTextContent("export")
    expect(span.style.color).toBe("rgb(215, 58, 73)")
    expect(span.style.fontWeight).toBe("bold")
    expect(span.style.getPropertyValue("--shiki-dark")).toBe("#f97583")
  })
})
