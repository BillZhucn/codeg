import { render, waitFor } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}))
vi.mock("@/hooks/use-open-url-target", () => ({
  useOpenUrlTarget: () => () => ({ kind: "system", url: "" }),
  isPrimaryModifier: () => false,
}))
vi.mock("@/components/ai-elements/link-safety", () => ({
  useStreamdownLinkSafety: () => ({ enabled: false }),
}))

import { MessageResponse } from "./message"
import { ReasoningMarkdown } from "./reasoning"

describe("single-tilde strikethrough disabled (real Streamdown + @streamdown/cjk)", () => {
  it("keeps single tildes literal in static MessageResponse", async () => {
    const { container } = render(
      <MessageResponse>
        {"预计 10~20 分钟，或者 30~40 秒；~单波浪~ 和 ~~双波浪~~"}
      </MessageResponse>
    )
    await waitFor(() => {
      expect(container.querySelector("del")?.textContent).toBe("双波浪")
    })
    expect(container.querySelectorAll("del")).toHaveLength(1)
    expect(container.textContent).toContain("10~20 分钟，或者 30~40 秒")
    expect(container.textContent).toContain("~单波浪~")
  })

  it("preserves CJK punctuation double-tilde strikethrough in MessageResponse", async () => {
    const { container } = render(
      <MessageResponse>{"中文~~（删除线）~~测试"}</MessageResponse>
    )
    await waitFor(() => {
      expect(container.querySelector("del")?.textContent).toBe("（删除线）")
    })
  })

  it("skips remend single-tilde escaping during streaming and keeps Windows paths intact", async () => {
    const { container } = render(
      <MessageResponse mode="streaming" parseIncompleteMarkdown>
        {"预计 10~20 分钟，或者 30~40 秒；路径 C:\\a\\1~2\\b；这是~~正在输入"}
      </MessageResponse>
    )
    await waitFor(() => {
      expect(container.querySelector("del")?.textContent).toBe("正在输入")
    })
    expect(container.querySelectorAll("del")).toHaveLength(1)
    expect(container.textContent).toContain("10~20 分钟，或者 30~40 秒")
    expect(container.textContent).toContain("C:\\a\\1~2\\b")
    expect(container.textContent).not.toContain("\\~")
  })

  it.each([false, true])(
    "keeps single tildes literal in ReasoningMarkdown (isStreaming=%s)",
    async (isStreaming) => {
      const { container } = render(
        <ReasoningMarkdown isStreaming={isStreaming}>
          {"约~100ms，峰值~200ms，~~旧结论~~"}
        </ReasoningMarkdown>
      )
      await waitFor(() => {
        expect(container.querySelector("del")?.textContent).toBe("旧结论")
      })
      expect(container.querySelectorAll("del")).toHaveLength(1)
      expect(container.textContent).toContain("约~100ms，峰值~200ms")
    }
  )
})
