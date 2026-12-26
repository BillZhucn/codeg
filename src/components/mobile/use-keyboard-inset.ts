"use client"

import { useEffect } from "react"

import { isEditableElement } from "@/lib/blur-focused-element"

/**
 * Keeps `--kb-inset` on the document root at the on-screen keyboard's height,
 * in CSS pixels, so a screen's bottom edge can stay above it
 * (`pb-[max(var(--safe-bottom),var(--kb-inset))]`) — a CSS variable,
 * not React state, so typing never re-renders anything (plan §4).
 *
 * A native wrapper's own figure wins when it reports one
 * (`window.__codegShell.keyboardInset`); otherwise it is what the visual
 * viewport leaves of the layout viewport. Written at most once a frame.
 */
export function readKeyboardInset(win: Window = window): number {
  const shell = (
    win as unknown as { __codegShell?: { keyboardInset?: unknown } }
  ).__codegShell
  if (shell && typeof shell.keyboardInset === "number") {
    return Math.max(0, Math.round(shell.keyboardInset))
  }
  const vv = win.visualViewport
  if (!vv) return 0
  return Math.max(0, Math.round(win.innerHeight - vv.height - vv.offsetTop))
}

export function useKeyboardInset(): void {
  useEffect(() => {
    const root = document.documentElement
    let frame = 0
    let focusOutFrame = 0
    let last = -1
    const write = () => {
      frame = 0
      const inset = readKeyboardInset()
      if (inset === last) return
      last = inset
      root.style.setProperty("--kb-inset", `${inset}px`)
    }
    const schedule = () => {
      if (frame === 0) frame = requestAnimationFrame(write)
    }
    const onFocusOut = () => {
      if (focusOutFrame !== 0) cancelAnimationFrame(focusOutFrame)
      focusOutFrame = requestAnimationFrame(() => {
        focusOutFrame = 0
        if (isEditableElement(document.activeElement)) return
        // If iOS WebKit panned the root viewport while an input was focused,
        // snap it back once editing ends so fixed layers and `--kb-inset`
        // never stay offset.
        if (window.scrollX !== 0 || window.scrollY !== 0) {
          window.scrollTo(0, 0)
        }
        write()
      })
    }
    write()
    const vv = window.visualViewport
    vv?.addEventListener("resize", schedule)
    vv?.addEventListener("scroll", schedule)
    window.addEventListener("resize", schedule)
    window.addEventListener("codeg:shell-keyboard", schedule)
    document.addEventListener("focusout", onFocusOut)
    return () => {
      if (frame !== 0) cancelAnimationFrame(frame)
      if (focusOutFrame !== 0) cancelAnimationFrame(focusOutFrame)
      vv?.removeEventListener("resize", schedule)
      vv?.removeEventListener("scroll", schedule)
      window.removeEventListener("resize", schedule)
      window.removeEventListener("codeg:shell-keyboard", schedule)
      document.removeEventListener("focusout", onFocusOut)
      root.style.removeProperty("--kb-inset")
    }
  }, [])
}
