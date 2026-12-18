import type { ReactNode } from "react"
import { render, screen } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"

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

import { CodeBlock } from "./code-block"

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
