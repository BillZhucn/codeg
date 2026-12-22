"use client"

import { useEffect, useRef } from "react"
import {
  markers,
  tracks,
  type MatrixPhase,
  type MotionPhase,
} from "./session-matrix-frames"
import styles from "./session-matrix.module.css"

function opacity(value: string) {
  return Number.parseInt(value, 16) / 15
}

function animate(el: SVGSVGElement, phase: MotionPhase) {
  const { ms, frames } = tracks[phase]
  // Close the loop at the first frame. No JS clock or render per token/frame.
  const loop = [...frames, frames[0]]
  const animations: Animation[] = []
  for (const dot of el.querySelectorAll("circle")) {
    const i = Number(dot.dataset.index)
    const values = loop.map((frame) => opacity(frame[i]))
    if (values.every((v) => v === values[0])) continue
    animations.push(
      dot.animate({ opacity: values }, { duration: ms, iterations: Infinity })
    )
  }
  return () => animations.forEach((animation) => animation.cancel())
}

type Candidate = { phase: MotionPhase; selected: boolean; visible: boolean }

/** One moving indicator per sidebar, even when Recent duplicates a row.
 * Prefer a visible selected session. Offscreen buffered rows remain still. */
export function createMatrixMotion() {
  const candidates = new Map<SVGSVGElement, Candidate>()
  let observer: IntersectionObserver | undefined
  let reduced: MediaQueryList | undefined
  let current: SVGSVGElement | undefined
  let cancel: (() => void) | undefined

  function choose() {
    let next: SVGSVGElement | undefined
    if (!document.hidden && !reduced?.matches) {
      for (const [node, candidate] of candidates) {
        if (!candidate.visible) continue
        next ??= node
        if (candidate.selected) {
          next = node
          break
        }
      }
    }
    if (next === current) return
    cancel?.()
    current = next
    const phase = next && candidates.get(next)?.phase
    cancel = next && phase ? animate(next, phase) : undefined
  }

  return (el: SVGSVGElement, phase: MotionPhase, selected: boolean) => {
    if (
      typeof IntersectionObserver === "undefined" ||
      typeof el.animate !== "function"
    )
      return
    if (!observer) {
      reduced = window.matchMedia("(prefers-reduced-motion: reduce)")
      reduced.addEventListener("change", choose)
      document.addEventListener("visibilitychange", choose)
      observer = new IntersectionObserver((entries) => {
        for (const entry of entries) {
          const candidate = candidates.get(entry.target as SVGSVGElement)
          if (candidate) candidate.visible = entry.isIntersecting
        }
        choose()
      })
    }
    candidates.set(el, { phase, selected, visible: false })
    observer.observe(el)
    return () => {
      observer?.unobserve(el)
      candidates.delete(el)
      choose()
      if (!candidates.size) {
        observer?.disconnect()
        observer = undefined
        reduced?.removeEventListener("change", choose)
        document.removeEventListener("visibilitychange", choose)
      }
    }
  }
}

export type MatrixMotion = ReturnType<typeof createMatrixMotion>

export function SessionMatrixIcon({
  phase,
  selected,
  motion,
}: {
  phase: MatrixPhase
  selected: boolean
  motion?: MatrixMotion
}) {
  const ref = useRef<SVGSVGElement>(null)
  const moving = phase in tracks ? (phase as MotionPhase) : null
  useEffect(() => {
    if (ref.current && motion && moving)
      return motion(ref.current, moving, selected)
  }, [moving, motion, selected])

  const track = moving && tracks[moving]
  const poster = track ? track.poster : markers[phase as keyof typeof markers]
  return (
    <svg
      ref={ref}
      aria-hidden="true"
      data-matrix-icon={phase}
      className={styles.icon}
      viewBox="0 0 70 70"
      fill="currentColor"
    >
      {Array.from(poster, (value, i) => {
        if (value === "0" && !track?.frames.some((frame) => frame[i] !== "0"))
          return null
        return (
          <circle
            key={i}
            data-index={i}
            cx={5 + (i % 7) * 10}
            cy={5 + Math.floor(i / 7) * 10}
            r={3.5}
            opacity={opacity(value)}
          />
        )
      })}
    </svg>
  )
}
