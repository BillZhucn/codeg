import { fireEvent, render, screen } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"

import { SessionLinkOpenerContext } from "@/components/ai-elements/session-link-opener"

import { KnownInvocationsProvider } from "./known-invocations-context"
import { PlainTextWithBadges } from "./plain-text-with-badges"

const badge = (c: HTMLElement, kind: string) =>
  c.querySelector(`[data-reference-badge][data-ref-type='${kind}']`)

describe("PlainTextWithBadges", () => {
  it("renders plain prose as text with no badge", () => {
    const { container } = render(<PlainTextWithBadges text="just some text" />)
    expect(container.textContent).toBe("just some text")
    expect(container.querySelector("[data-reference-badge]")).toBeNull()
  })

  it("reads the message in the direction of its own text", () => {
    // An English message in the Arabic interface keeps its full stop at the
    // end; an Arabic one in an English interface reads right to left.
    const plain = render(<PlainTextWithBadges text="Commit it." />)
    expect(plain.container.firstElementChild).toHaveAttribute("dir", "auto")
    plain.unmount()
    const quoted = render(<PlainTextWithBadges text={"> quoted\nreply"} />)
    expect(quoted.container.firstElementChild).toHaveAttribute("dir", "auto")
  })

  it("renders Markdown syntax verbatim (no formatting elements)", () => {
    const { container } = render(
      <PlainTextWithBadges text={"# Heading\n**bold**\n- item"} />
    )
    expect(container.querySelector("h1")).toBeNull()
    expect(container.querySelector("strong")).toBeNull()
    expect(container.querySelector("li")).toBeNull()
    expect(container.textContent).toContain("# Heading")
    expect(container.textContent).toContain("**bold**")
    expect(container.textContent).toContain("- item")
  })

  it("renders each reference kind as its badge, in place", () => {
    const { container: file } = render(
      <PlainTextWithBadges text="edit [app.ts](file:///repo/app.ts) here" />
    )
    expect(badge(file, "file")).not.toBeNull()
    expect(file.textContent).toContain("edit")
    expect(file.textContent).toContain("here")

    const { container: agent } = render(
      <PlainTextWithBadges text="[@Codex](codeg://agent/codex)" />
    )
    expect(badge(agent, "agent")).not.toBeNull()

    const { container: session } = render(
      <PlainTextWithBadges text="[#42](codeg://session/42)" />
    )
    expect(badge(session, "session")).not.toBeNull()

    const { container: commit } = render(
      <PlainTextWithBadges text="[a1b2c3d](codeg://commit/%2Frepo@a1b2c3ddeadbeef)" />
    )
    expect(badge(commit, "commit")).not.toBeNull()
  })

  it("badges a bare /command token the agent advertises, but not a path", () => {
    const { container: cmd } = render(
      <KnownInvocationsProvider value={new Set(["/review"])}>
        <PlainTextWithBadges text="run /review please" />
      </KnownInvocationsProvider>
    )
    expect(badge(cmd, "skill")).not.toBeNull()
    // The badge shows the bare name (no `/` prefix), matching the composer.
    expect(cmd.textContent).toContain("review")
    expect(cmd.textContent).not.toContain("/review")

    const { container: path } = render(
      <KnownInvocationsProvider value={new Set(["/review"])}>
        <PlainTextWithBadges text="see /usr/bin for it" />
      </KnownInvocationsProvider>
    )
    expect(badge(path, "skill")).toBeNull()
    expect(path.textContent).toContain("/usr/bin")
  })

  it("leaves a slash word the agent does not advertise as text", () => {
    // `/tmp` has the shape of a command; it is not one this agent has.
    const { container } = render(
      <KnownInvocationsProvider value={new Set(["/review"])}>
        <PlainTextWithBadges text="clean /tmp and /rev, then /review" />
      </KnownInvocationsProvider>
    )
    const badges = container.querySelectorAll("[data-reference-badge]")
    expect(badges).toHaveLength(1)
    expect(container.textContent).toContain("clean /tmp and /rev, then ")
  })

  it("badges no bare token without an advertised list", () => {
    // No provider (an embed with no agent) or an agent that has not advertised
    // its commands yet: nothing can be verified, so nothing is claimed.
    const { container: none } = render(
      <PlainTextWithBadges text="run /review please" />
    )
    expect(none.querySelector("[data-reference-badge]")).toBeNull()
    expect(none.textContent).toBe("run /review please")

    const { container: empty } = render(
      <KnownInvocationsProvider value={new Set()}>
        <PlainTextWithBadges text="run /review please" />
      </KnownInvocationsProvider>
    )
    expect(empty.querySelector("[data-reference-badge]")).toBeNull()
  })

  it("re-badges when the advertised list arrives", () => {
    const { container, rerender } = render(
      <KnownInvocationsProvider value={new Set()}>
        <PlainTextWithBadges text="run /review please" />
      </KnownInvocationsProvider>
    )
    expect(badge(container, "skill")).toBeNull()
    rerender(
      <KnownInvocationsProvider value={new Set(["/review"])}>
        <PlainTextWithBadges text="run /review please" />
      </KnownInvocationsProvider>
    )
    expect(badge(container, "skill")).not.toBeNull()
  })

  it("gives a file badge — and only a file badge — the hover-actions anchor", () => {
    const { container: file } = render(
      <PlainTextWithBadges text="edit [app.ts](file:///repo/app.ts) here" />
    )
    const hoverAnchor = file.querySelector("[data-file-actions]")
    expect(hoverAnchor).not.toBeNull()
    expect(hoverAnchor?.contains(badge(file, "file"))).toBe(true)

    // A path-less embedded attachment renders as a file badge too, but there is
    // nothing to reveal or copy — no anchor.
    const { container: embedded } = render(
      <PlainTextWithBadges text="[report.pdf](codeg://embedded/abc-123)" />
    )
    expect(badge(embedded, "file")).not.toBeNull()
    expect(embedded.querySelector("[data-file-actions]")).toBeNull()

    const { container: session } = render(
      <PlainTextWithBadges text="[#42](codeg://session/42)" />
    )
    expect(session.querySelector("[data-file-actions]")).toBeNull()
  })

  it("does NOT badge a non-reference http link", () => {
    const { container } = render(
      <PlainTextWithBadges text="[docs](https://example.com)" />
    )
    expect(container.querySelector("[data-reference-badge]")).toBeNull()
    expect(container.textContent).toBe("[docs](https://example.com)")
  })

  it("preserves newlines via pre-wrap", () => {
    const { container } = render(<PlainTextWithBadges text={"a\nb"} />)
    const root = container.firstElementChild as HTMLElement
    expect(root.className).toContain("whitespace-pre-wrap")
    expect(container.textContent).toBe("a\nb")
  })

  describe("quote blocks", () => {
    const quotes = (c: HTMLElement) =>
      Array.from(c.querySelectorAll("[data-testid='user-message-quote']"))

    it("renders a quoted run as a rule block with the markers dropped", () => {
      const { container } = render(
        <PlainTextWithBadges text={"> first\n> second"} />
      )
      const [quote] = quotes(container)
      expect(quote).toBeDefined()
      expect(quote.className).toContain("border-s-2")
      expect(quote.textContent).toBe("first\nsecond")
      // No stray marker anywhere in the bubble.
      expect(container.textContent).not.toContain(">")
    })

    it("keeps the prose after a quote as its own block", () => {
      // The shape the quote action produces: quote, blank separator, question.
      const { container } = render(
        <PlainTextWithBadges text={"> quoted\n\nmy question"} />
      )
      expect(quotes(container)).toHaveLength(1)
      expect(quotes(container)[0].textContent).toBe("quoted")
      // The separator blank line is structure, not content — it must not also
      // survive as a literal newline on top of the block gap.
      expect(container.textContent).toBe("quotedmy question")
    })

    it("nests a doubly-marked quote", () => {
      const { container } = render(<PlainTextWithBadges text="> > deep" />)
      const found = quotes(container)
      expect(found).toHaveLength(2)
      expect(found[0].contains(found[1])).toBe(true)
      expect(found[1].textContent).toBe("deep")
    })

    it("keeps nested comments paired with their own quotes", () => {
      render(
        <PlainTextWithBadges text={"> > code\n> ↳ first note\n↳ second note"} />
      )
      const [outer, inner] = screen.getAllByTestId("user-message-quote")
      const [first, second] = screen.getAllByTestId(
        "user-message-quote-comment"
      )
      expect(first).toHaveTextContent("first note")
      expect(second).toHaveTextContent("second note")
      expect(inner.nextElementSibling).toBe(first)
      expect(outer.nextElementSibling).toBe(second)
    })

    it("still badges references inside a quote", () => {
      const { container } = render(
        <PlainTextWithBadges text="> edit [app.ts](file:///repo/app.ts) now" />
      )
      const [quote] = quotes(container)
      expect(quote.querySelector("[data-reference-badge]")).not.toBeNull()
      expect(quote.textContent).toContain("now")
    })

    it("does NOT widen Markdown rendering beyond the quote marker", () => {
      const { container } = render(
        <PlainTextWithBadges text={"> # Heading\n> **bold**\n> - item"} />
      )
      expect(container.querySelector("h1")).toBeNull()
      expect(container.querySelector("strong")).toBeNull()
      expect(container.querySelector("li")).toBeNull()
      expect(quotes(container)[0].textContent).toBe(
        "# Heading\n**bold**\n- item"
      )
    })

    it("leaves a `>` that is not line-leading literal", () => {
      const { container } = render(<PlainTextWithBadges text="2 > 1 is true" />)
      expect(quotes(container)).toHaveLength(0)
      expect(container.textContent).toBe("2 > 1 is true")
    })

    it("collapses long multi-line and long single-line top-level quotes with toggle", () => {
      const longMulti = "> l1\n> l2\n> l3\n> l4\n\nreply"
      const { container } = render(
        <PlainTextWithBadges
          text={longMulti}
          quoteLabels={{ showMore: "Expand", showLess: "Collapse" }}
        />
      )
      const [quote] = quotes(container)
      expect(quote).toHaveAttribute("data-quote-collapsed", "true")
      const toggle = screen.getByTestId("user-message-quote-toggle")
      expect(toggle).toHaveAttribute("aria-expanded", "false")
      expect(toggle).toHaveTextContent("Expand")

      fireEvent.click(toggle)
      expect(quote).not.toHaveAttribute("data-quote-collapsed")
      expect(toggle).toHaveAttribute("aria-expanded", "true")
      expect(toggle).toHaveTextContent("Collapse")

      const longSingle = `> ${"a".repeat(190)}`
      const single = render(<PlainTextWithBadges text={longSingle} />)
      expect(quotes(single.container)[0]).toHaveAttribute(
        "data-quote-collapsed",
        "true"
      )
      expect(
        single.container.querySelectorAll(
          "[data-testid=user-message-quote-toggle]"
        )
      ).toHaveLength(1)
    })

    it("keeps nested inner quotes non-collapsible", () => {
      const { container } = render(
        <PlainTextWithBadges text={"> > l1\n> > l2\n> > l3\n> > l4"} />
      )
      const found = quotes(container)
      expect(found).toHaveLength(2)
      expect(found[0]).toHaveAttribute("data-quote-collapsed", "true")
      expect(found[1]).not.toHaveAttribute("data-quote-collapsed")
      expect(
        container.querySelectorAll("[data-testid=user-message-quote-toggle]")
      ).toHaveLength(1)
    })

    it("renders each quote card paired directly above its bound optional comment, then trailing body prose", () => {
      const text = [
        "> 旧版 CST：主力已用 CST 2026 的话，卸载",
        "↳ 卸载 [app.ts](file:///repo/app.ts)",
        "",
        "> 要保留里面的 Firedrake 环境",
        "↳ 终端运行 Optimize-VHD 报错",
        "",
        "请按上面两点处理",
      ].join("\n")

      const { container } = render(<PlainTextWithBadges text={text} />)
      const pairs = screen.getAllByTestId("user-message-quote-pair")
      expect(pairs).toHaveLength(2)

      const comments = screen.getAllByTestId("user-message-quote-comment")
      expect(comments).toHaveLength(2)
      expect(comments[0].textContent).toContain("卸载")
      expect(badge(comments[0], "file")).not.toBeNull()
      expect(comments[1].textContent).toBe("终端运行 Optimize-VHD 报错")
      expect(container.textContent).not.toContain("↳")
      expect(container.textContent).toContain("请按上面两点处理")
    })
  })

  describe("session reference links", () => {
    it("opens a numeric session badge when SessionLinkOpenerContext is provided and stops propagation", () => {
      const open = vi.fn()
      const outerClick = vi.fn()
      render(
        <div onClick={outerClick}>
          <SessionLinkOpenerContext.Provider value={open}>
            <PlainTextWithBadges text="see [#42](codeg://session/42) now" />
          </SessionLinkOpenerContext.Provider>
        </div>
      )
      const button = screen.getByRole("button")
      expect(button).toHaveAttribute("data-session-link", "42")
      expect(button.querySelector("[data-ref-type='session']")).not.toBeNull()
      fireEvent.click(button)
      expect(open).toHaveBeenCalledWith(42)
      expect(outerClick).not.toHaveBeenCalled()
    })

    it("makes numeric session badges clickable inside quote blocks", () => {
      const open = vi.fn()
      render(
        <SessionLinkOpenerContext.Provider value={open}>
          <PlainTextWithBadges text="> see [#42](codeg://session/42)" />
        </SessionLinkOpenerContext.Provider>
      )
      const button = screen.getByRole("button")
      expect(button).toHaveAttribute("data-session-link", "42")
      fireEvent.click(button)
      expect(open).toHaveBeenCalledWith(42)
    })

    it("keeps session badges inert without an opener or for invalid/non-numeric ids", () => {
      const noProvider = render(
        <PlainTextWithBadges text="[#42](codeg://session/42)" />
      )
      expect(screen.queryByRole("button")).toBeNull()
      expect(badge(noProvider.container, "session")).not.toBeNull()
      noProvider.unmount()

      const open = vi.fn()
      for (const id of ["codex_abc", "0", "042", "9999999999999999"]) {
        const view = render(
          <SessionLinkOpenerContext.Provider value={open}>
            <PlainTextWithBadges text={`[Old](codeg://session/${id})`} />
          </SessionLinkOpenerContext.Provider>
        )
        expect(screen.queryByRole("button")).toBeNull()
        expect(badge(view.container, "session")).not.toBeNull()
        view.unmount()
      }
    })

    it("renders a clickable session badge for incoming cross-session message envelopes", () => {
      const open = vi.fn()
      render(
        <SessionLinkOpenerContext.Provider value={open}>
          <PlainTextWithBadges
            text={
              "[Message from codeg://session/12 (antigravity · Main chat)]\nhi"
            }
          />
        </SessionLinkOpenerContext.Provider>
      )
      const button = screen.getByRole("button")
      expect(button).toHaveAttribute("data-session-link", "12")
      expect(button.textContent).toContain("#12 · Main chat")
      fireEvent.click(button)
      expect(open).toHaveBeenCalledWith(12)
    })
  })
})
