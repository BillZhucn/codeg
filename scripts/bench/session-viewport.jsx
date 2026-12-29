// Real scroll + virtualization, synthetic messages, buttons and delivery.
// Use a fresh key per cold visit. Check the last row, not a loading marker.
import { createRoot } from "react-dom/client"
import { useState } from "react"
import { MessageThread } from "@/components/ai-elements/message-thread"
import { VirtualizedMessageThread } from "@/components/message/virtualized-message-thread"

const ids = (n) => Array.from({ length: n }, (_, i) => i)
const frame = () => new Promise((resolve) => requestAnimationFrame(resolve))
const empty = []
const key = (x) => x.id
const prepare = process.env.CODEG_PREPARE === "1"
function renderRow(x) {
  return (
    <div data-probe={x.id} style={{ minHeight: x.height, padding: 4 }}>
      {x.text}
    </div>
  )
}
function makeRows(id) {
  return ids(120).map((i) => ({
    id: id + "-" + i,
    text:
      (i === 119
        ? "Final answer"
        : i % 3
          ? "Tool step"
          : "Intermediate update") +
      " " +
      id +
      " " +
      i,
    height: 24 + ((i * 23) % 120),
  }))
}

function Workspace({ size, onArrival }) {
  const [session, setSession] = useState(null)
  const [entries, setEntries] = useState(empty)
  function open(id) {
    setSession(id)
    setEntries(empty)
    setTimeout(() => {
      onArrival()
      setEntries(makeRows(id))
    }, 45)
  }
  const loading = !entries.length
  return (
    <>
      <nav>
        {ids(size).map((id) => (
          <button
            type="button"
            key={id}
            data-session={id}
            onClick={() => open(id)}
          >
            {id}
          </button>
        ))}
      </nav>
      {session != null && (
        <main key={session}>
          {loading && !prepare ? (
            <span>Loading</span>
          ) : (
            <MessageThread className="flex-1 min-h-0" resize="instant">
              <VirtualizedMessageThread
                preparing={loading}
                items={entries}
                getItemKey={key}
                renderItem={renderRow}
                scrollRestoreKey={size * 1000 + session}
                prependScopeKey={size * 1000 + session}
              />
              {loading && (
                <span style={{ position: "absolute", inset: 0 }}>Loading</span>
              )}
            </MessageThread>
          )}
        </main>
      )}
    </>
  )
}
function visible(node) {
  if (!node) return false
  const box = node.getBoundingClientRect()
  const hit = document.elementFromPoint(box.left + 12, box.top + 8)
  return (
    box.height > 0 &&
    node.contains(hit) &&
    node.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
  )
}

export async function measure() {
  const app = document.getElementById("app")
  const results = []
  for (const size of [10, 50, 150]) {
    const root = createRoot(app)
    let arrived = 0
    function onArrival() {
      arrived = performance.now()
    }
    root.render(<Workspace size={size} onArrival={onArrival} />)
    while (!app.querySelector("button")) await frame()
    for (const index of ids(10)) {
      await frame()
      const button = app.querySelector('[data-session="' + index + '"]')
      arrived = 0
      const clicked = performance.now()
      button.click()
      const target = index + "-119"
      let missed = 0
      while (!visible(app.querySelector('[data-probe="' + target + '"]'))) {
        if (performance.now() - clicked > 2500)
          throw new Error(
            "Tail never visible: " + target + " / " + app.innerText.slice(-95)
          )
        await frame()
        if (arrived) missed++
        if (
          app.querySelector('[data-probe]:not([data-probe^="' + index + '-"])')
        )
          throw new Error("Wrong session")
      }
      const now = performance.now()
      if (!arrived) throw new Error("Stale tail")
      results.push({
        size,
        index,
        click: now - clicked,
        content: now - arrived,
        frames: missed,
      })
      await frame()
    }
    root.unmount()
  }
  // Let cleanup effects, observers and pending scroll frames settle before
  // the runner samples the renderer heap. These frames are not timed.
  for (let i = 0; i < 6; i++) await frame()
  return results
}
