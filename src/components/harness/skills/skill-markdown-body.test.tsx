import { render } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"

vi.mock("@/lib/platform", () => ({
  openUrl: vi.fn(() => Promise.resolve()),
}))

import { SkillMarkdownBody } from "./skill-markdown-body"

describe("SkillMarkdownBody", () => {
  it("keeps single tildes literal while preserving double-tilde strikethrough", () => {
    const { container } = render(
      <SkillMarkdownBody markdown="间隔 3~5 分钟，重试 1~2 次，~~已废弃~~" />
    )
    expect(container.querySelectorAll("del")).toHaveLength(1)
    expect(container.querySelector("del")?.textContent).toBe("已废弃")
    expect(container.textContent).toContain("间隔 3~5 分钟，重试 1~2 次")
  })
})
