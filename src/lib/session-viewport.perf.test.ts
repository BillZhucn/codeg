// @vitest-environment node
import { execFileSync, spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs"
import { createServer, type ServerResponse } from "node:http"
import { tmpdir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { expect, it } from "vitest"

type Sample = {
  size: number
  index: number
  click: number
  content: number
  frames: number
  deferred: number
  heapBytes?: number
}

async function bundle(base?: string) {
  const { build } = await import("esbuild")
  const result = await build({
    entryPoints: ["scripts/bench/session-viewport.jsx"],
    write: false,
    platform: "browser",
    bundle: true,
    format: "iife",
    globalName: "fixture",
    jsx: "automatic",
    minify: true,
    define: {
      "process.env.NODE_ENV": '"production"',
      "process.env.CODEG_PREPARE": JSON.stringify(base ? "0" : "1"),
    },
    alias: { "@": resolve("src") },
    plugins: [
      {
        name: "viewport-fixture",
        setup(b) {
          b.onResolve(
            {
              filter:
                /^(next-intl|@\/hooks\/use-appearance|@\/components\/ui\/button)$/,
            },
            (args) => ({ path: args.path, namespace: "stubs" })
          )
          b.onLoad({ filter: /.*/, namespace: "stubs" }, () => ({
            contents:
              "export const Button='button',useChatAnimationsEnabled=()=>false,useTranslations=()=>x=>x",
          }))
          // No checkout or generated build tree: both variants use the same
          // installed React and Virtua and differ only by the viewport change.
          if (base)
            b.onLoad(
              { filter: /[\\/]virtualized-message-thread\.tsx$/ },
              (args) => ({
                contents: execFileSync(
                  "git",
                  [
                    "show",
                    base +
                      ":src/components/message/virtualized-message-thread.tsx",
                  ],
                  { encoding: "utf8", windowsHide: true }
                ),
                loader: "tsx",
                resolveDir: dirname(args.path),
              })
            )
        },
      },
    ],
  })
  return result.outputFiles[0].text
}

// A separate headless Chromium with no debugging port, user profile or
// workspace access. Keep load pending until the frame loop reports results.
async function observe(chrome: string, code: string) {
  const token = "/" + randomUUID()
  let accept!: (rows: Sample[]) => void
  let fail!: (error: Error) => void
  const resultPromise = new Promise<Sample[]>((resolve, reject) => {
    accept = resolve
    fail = reject
  })
  const report = { resolve: accept, reject: fail, promise: resultPromise }
  let hold: ServerResponse | undefined
  const server = createServer((req, res) => {
    res.setHeader("Cache-Control", "no-store")
    if (req.url === token + "/pending") {
      hold = res
      return
    }
    if (req.url === token + "/fixture.js") {
      res.setHeader("Content-Type", "text/javascript")
      res.end(code)
      return
    }
    if (req.url === token + "/done" && req.method === "POST") {
      let body = ""
      req.on("data", (chunk) => {
        body += chunk
        if (body.length > 65536) req.destroy()
      })
      req.on("end", () => {
        res.end("ok")
        hold?.end()
        try {
          const result = JSON.parse(body)
          if (!Array.isArray(result)) throw new Error(String(result))
          report.resolve(result)
        } catch (error) {
          report.reject(
            error instanceof Error ? error : new Error(String(error))
          )
        }
      })
      return
    }
    if (req.url !== token) {
      res.writeHead(404).end()
      return
    }
    res.setHeader("Content-Type", "text/html; charset=utf-8")
    res.end(`<!doctype html><style>
      body{margin:0}nav{height:45px;white-space:nowrap;overflow:hidden}
      main{display:flex;flex-direction:column;height:560px;width:760px}
      .relative{position:relative}.flex-1{flex:1}.min-h-0{min-height:0}.overflow-y-hidden{overflow-y:hidden}
      .flex{display:flex}.flex-col{flex-direction:column}.chat-scroll-port{overflow-anchor:none}
    </style><div id="app"></div><img hidden src="${token}/pending">
    <script>function done(data){fetch("${token}/done",{method:"POST",body:JSON.stringify(data)})}
    let deferred=0
    window.onerror=msg=>{
      if(msg==="ResizeObserver loop completed with undelivered notifications.") deferred++
      else done(String(msg))
    }</script><script src="${token}/fixture.js"></script>
    <script>fixture.measure().then(rows=>{
      window.gc?.()
      const heapBytes=performance.memory?.usedJSHeapSize
      done(rows.map(r=>({...r,deferred,heapBytes})))
    },err=>done(String(err)))</script>`)
  })
  const parent = realpathSync(tmpdir())
  const profile = mkdtempSync(join(parent, "codeg-view-test-"))
  let child: ReturnType<typeof spawn> | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    server.listen(0, "127.0.0.1")
    await once(server, "listening")
    const addr = server.address()
    if (!addr || typeof addr === "string")
      throw new Error("Missing loopback port")
    child = spawn(
      chrome,
      [
        "--headless",
        "--dump-dom",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-background-networking",
        "--disable-sync",
        "--disable-extensions",
        "--enable-precise-memory-info",
        "--js-flags=--expose-gc",
        "--disk-cache-size=1",
        "--window-size=960,800",
        "--user-data-dir=" + profile,
        "http://127.0.0.1:" + addr.port + token,
      ],
      { stdio: "ignore", windowsHide: true }
    )
    const closed = new Promise<void>((resolve) =>
      child!.once("close", () => resolve())
    )
    child.once("error", report.reject)
    child.once("close", (code) =>
      report.reject(new Error("Chromium exited before sample: " + code))
    )
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error("Chromium viewport timed out")),
        30000
      )
    })
    const [samples] = await Promise.race([
      Promise.all([report.promise, closed]),
      timeout,
    ])
    if (child.exitCode !== 0) throw new Error("Chromium did not exit cleanly")
    return samples
  } finally {
    clearTimeout(timer)
    hold?.end()
    server.closeAllConnections()
    server.close()
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      const done = once(child, "close")
      child.kill()
      await done
    }
    if (
      dirname(realpathSync(profile)) !== parent ||
      !basename(profile).startsWith("codeg-view-test-")
    )
      throw new Error("Unexpected profile path")
    rmSync(profile, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 200,
    })
  }
}

function stats(rows: Sample[], field: "click" | "content" | "frames") {
  const samples = rows.map((r) => r[field]).sort((a, b) => a - b)
  return [0.5, 0.95].map((p) =>
    Number(samples[Math.ceil(samples.length * p) - 1].toFixed(2))
  )
}

it.skipIf(process.env.CODEG_VIEWPORT_BENCH !== "1")(
  "times clicks until the correct last message becomes visible",
  async () => {
    const chrome =
      process.env.CODEG_TEST_CHROME ??
      [
        "C:/Program Files/Google/Chrome/Application/chrome.exe",
        "/usr/bin/google-chrome",
        "/usr/bin/chromium",
      ].find(existsSync)
    if (!chrome)
      throw new Error("Set CODEG_TEST_CHROME to a Chromium executable")
    const base =
      process.env.CODEG_VIEWPORT_BASE ??
      "dfc93c0bf547d522572af7e487dbdd1c7305f1ba"
    if (!/^[0-9a-f]{7,40}$/.test(base))
      throw new Error("Expected base commit SHA")
    const codes = [await bundle(base), await bundle()]
    const samples: Sample[][] = [[], []]
    for (const index of [0, 1, 1, 0]) {
      const batch = await observe(chrome, codes[index])
      expect(batch).toHaveLength(30)
      console.log(
        JSON.stringify({
          variant: index ? "candidate" : "base",
          deferredResizes: batch[0].deferred,
          postRunHeapBytes: batch[0].heapBytes,
        })
      )
      samples[index].push(...batch.filter((row) => row.index >= 2))
    }
    for (const [i, rows] of samples.entries()) {
      for (const size of [10, 50, 150, 0]) {
        const subset = rows.filter((r) => !size || r.size === size)
        console.log(
          JSON.stringify({
            variant: i ? "candidate" : "base",
            size: size || "all",
            n: subset.length,
            clickMs: stats(subset, "click"),
            arrivalMs: stats(subset, "content"),
            frames: stats(subset, "frames"),
          })
        )
      }
    }
  },
  145000
)
