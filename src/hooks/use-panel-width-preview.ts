import { useCallback, useLayoutEffect, useRef, useState } from "react"

/**
 * Preview a pointer drag in the shell only. Publishing each intermediate px
 * through context also re-renders the conversation and writes localStorage.
 * Keep the latest sample even when pointerup beats the next paint.
 */
export function usePanelWidthPreview(
  savedWidth: number,
  saveWidth: (width: number) => void
) {
  const [preview, setPreview] = useState<number | null>(null)
  const drag = useRef<{ width: number; frame: number | null } | null>(null)

  const stop = useCallback(() => {
    const pending = drag.current
    drag.current = null
    if (pending && pending.frame !== null) cancelAnimationFrame(pending.frame)
    return pending
  }, [])

  useLayoutEffect(() => {
    return () => {
      stop()
    }
  }, [stop])

  const onDragging = useCallback(
    (active: boolean) => {
      const pending = stop()
      if (active) {
        drag.current = { width: savedWidth, frame: null }
      } else if (pending) {
        setPreview(null)
        if (Math.abs(pending.width - savedWidth) >= 1) saveWidth(pending.width)
      }
    },
    [saveWidth, savedWidth, stop]
  )

  const setWidth = useCallback(
    (width: number) => {
      const pending = drag.current
      if (Math.abs(width - (pending?.width ?? savedWidth)) < 1) return
      if (!pending) {
        // Keyboard resizing has no drag start/end pair.
        saveWidth(width)
        return
      }
      pending.width = width
      if (pending.frame !== null) return
      pending.frame = requestAnimationFrame(() => {
        pending.frame = null
        setPreview(pending.width)
      })
    },
    [saveWidth, savedWidth]
  )

  const hasPendingFrame = useCallback(() => drag.current?.frame != null, [])
  return { width: preview ?? savedWidth, setWidth, onDragging, hasPendingFrame }
}
