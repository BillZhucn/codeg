import { createCjkPlugin } from "@streamdown/cjk"
import type { Nodes } from "mdast"
import remarkParse from "remark-parse"
import { defaultRemarkPlugins } from "streamdown"
import { unified } from "unified"
import { describe, expect, it } from "vitest"

import { markdownGfm } from "@/lib/markdown-gfm"

function collectNodes(input: string) {
  const patchedCjk = createCjkPlugin({ singleTilde: false })
  const processor = unified()
    .use(remarkParse)
    .use(patchedCjk.remarkPluginsBefore)
    .use(Object.values({ ...defaultRemarkPlugins, gfm: markdownGfm }))
    .use(patchedCjk.remarkPluginsAfter)
  const tree = processor.runSync(processor.parse(input)) as Nodes
  const deletes: string[] = []
  const links: string[] = []
  const walk = (node: Nodes) => {
    if (node.type === "delete") {
      const text = node.children
        .map((child) => ("value" in child ? child.value : child.type))
        .join("")
      deletes.push(text)
    }
    if (node.type === "link") {
      links.push(node.url)
    }
    if ("children" in node) {
      node.children.forEach(walk)
    }
  }
  walk(tree)
  return { deletes, links }
}

describe("Streamdown remark pipeline with singleTilde disabled", () => {
  it.each([
    "预计 10~20 分钟，或者 30~40 秒",
    "从 A~B 到 C~D",
    "路径~/foo和~/bar",
    "约~100ms，峰值~200ms",
    "中文~（不是删除线）~测试",
    "~foo~",
    "1~2~3",
  ])("keeps single tildes literal in %j", (input) => {
    expect(collectNodes(input).deletes).toEqual([])
  })

  it("preserves double-tilde strikethrough including CJK punctuation boundaries", () => {
    expect(collectNodes("这是~~真正的删除线~~应该保留").deletes).toEqual([
      "真正的删除线",
    ])
    expect(collectNodes("中文~~（删除线）~~测试").deletes).toEqual([
      "（删除线）",
    ])
    expect(collectNodes("~单波浪~ 和 ~~双波浪~~").deletes).toEqual(["双波浪"])
  })

  it("keeps CJK autolink boundary splitting intact", () => {
    expect(collectNodes("访问 https://example.com。说明")).toEqual({
      deletes: [],
      links: ["https://example.com"],
    })
  })
})
