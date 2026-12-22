import { cjk } from "@streamdown/cjk"
import type { Nodes } from "mdast"
import remarkParse from "remark-parse"
import { defaultRemarkPlugins, type CjkPlugin } from "streamdown"
import { unified } from "unified"
import { describe, expect, it } from "vitest"

import {
  GFM_NO_SINGLE_TILDE_OPTIONS,
  cjkPluginWithoutSingleTilde,
  remarkPluginsWithoutSingleTilde,
} from "./remark-no-single-tilde"

function collectNodes(input: string) {
  const patchedCjk = cjkPluginWithoutSingleTilde(cjk)
  const processor = unified()
    .use(remarkParse)
    .use(patchedCjk.remarkPluginsBefore)
    .use(remarkPluginsWithoutSingleTilde(defaultRemarkPlugins))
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

describe("remarkPluginsWithoutSingleTilde", () => {
  it("merges singleTilde: false into tuple gfm options without dropping existing fields", () => {
    const gfmFn = () => undefined
    const otherFn = () => undefined
    const result = remarkPluginsWithoutSingleTilde({
      gfm: [gfmFn, { tablePipeAlign: false }],
      codeMeta: otherFn,
    })
    expect(result).toEqual([
      [gfmFn, { tablePipeAlign: false, singleTilde: false }],
      otherFn,
    ])
  })

  it("wraps bare gfm plugin functions and preserves non-gfm entries in order", () => {
    const first = () => undefined
    const gfmFn = () => undefined
    const result = remarkPluginsWithoutSingleTilde({
      first,
      gfm: gfmFn,
    })
    expect(result).toEqual([first, [gfmFn, GFM_NO_SINGLE_TILDE_OPTIONS]])
  })

  it("returns an empty list for mocked empty defaultRemarkPlugins", () => {
    expect(remarkPluginsWithoutSingleTilde({})).toEqual([])
  })
})

describe("cjkPluginWithoutSingleTilde", () => {
  it("wraps remarkPluginsAfter, preserves remarkPluginsBefore, and syncs legacy remarkPlugins", () => {
    const before = () => undefined
    const afterA = () => undefined
    const afterB = () => undefined
    const plugin: CjkPlugin = {
      name: "cjk",
      type: "cjk",
      remarkPluginsBefore: [before],
      remarkPluginsAfter: [afterA, [afterB, { custom: true }]],
      remarkPlugins: [before, afterA, [afterB, { custom: true }]],
    }
    const patched = cjkPluginWithoutSingleTilde(plugin)
    expect(patched.remarkPluginsBefore).toEqual([before])
    expect(patched.remarkPluginsAfter).toEqual([
      [afterA, { singleTilde: false }],
      [afterB, { custom: true, singleTilde: false }],
    ])
    expect(patched.remarkPlugins).toEqual([
      before,
      [afterA, { singleTilde: false }],
      [afterB, { custom: true, singleTilde: false }],
    ])
  })

  it("returns empty mocked cjk stubs untouched", () => {
    const stub = {} as CjkPlugin
    expect(cjkPluginWithoutSingleTilde(stub)).toBe(stub)
  })
})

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
