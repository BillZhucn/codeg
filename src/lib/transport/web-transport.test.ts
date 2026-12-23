import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from "vitest"
import { WebTransport as RawWebTransport } from "./web-transport"

const createdTransports: RawWebTransport[] = []
class WebTransport extends RawWebTransport {
  constructor(baseUrl: string) {
    super(baseUrl)
    createdTransports.push(this)
  }
}

const pendingExchange = vi.hoisted(() => ({
  current: null as Promise<void> | null,
}))

vi.mock("./web-auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./web-auth")>()),
  pendingDeviceTokenExchange: () => pendingExchange.current,
}))

// Minimal controllable WebSocket stand-in: records instances and lets the test
// drive the lifecycle (open / __ready__ frame / drop) deterministically. The
// real browser WS is event-driven and opaque; this exposes the transitions the
// state machine reacts to.
class MockWebSocket {
  static OPEN = 1
  static CONNECTING = 0
  static CLOSING = 2
  static CLOSED = 3
  static instances: MockWebSocket[] = []
  readyState = MockWebSocket.CONNECTING
  onopen: (() => void) | null = null
  onmessage: ((ev: { data: string }) => void) | null = null
  onclose: (() => void) | null = null
  onerror: (() => void) | null = null
  sent: string[] = []
  constructor(
    public url: string,
    public protocols?: string | string[]
  ) {
    MockWebSocket.instances.push(this)
  }
  send(data: string) {
    this.sent.push(data)
  }
  close() {
    this.readyState = MockWebSocket.CLOSED
  }
  // ── test drivers ──
  open() {
    this.readyState = MockWebSocket.OPEN
    this.onopen?.()
  }
  ready() {
    this.onmessage?.({
      data: JSON.stringify({ channel: "__ready__", payload: null }),
    })
  }
  drop() {
    this.readyState = MockWebSocket.CLOSED
    this.onclose?.()
  }
}

function lastWs(): MockWebSocket {
  return MockWebSocket.instances[MockWebSocket.instances.length - 1]
}

let fetchMock: Mock

beforeEach(() => {
  vi.useFakeTimers()
  MockWebSocket.instances = []
  vi.stubGlobal("WebSocket", MockWebSocket)
  localStorage.setItem("codeg_token", "tok")
  fetchMock = vi.fn()
  vi.stubGlobal("fetch", fetchMock)
})

afterEach(() => {
  while (createdTransports.length > 0) {
    createdTransports.pop()?.destroy()
  }
  vi.unstubAllGlobals()
  vi.useRealTimers()
  localStorage.clear()
})

// Bring a fresh transport to the application-ready "connected" state.
// `eventStream()` synchronously triggers the WS connect (no await, unlike
// `subscribe()`), which keeps the timer/promise interleaving simple.
function connectReady() {
  const t = new WebTransport("http://localhost")
  t.eventStream()
  const ws = lastWs()
  ws.open()
  ws.ready()
  return { t, ws }
}

const ok200 = () => ({ status: 200, ok: true, json: async () => ({}) })
// Codeg's own 401 carries its bearer challenge (`web/auth.rs`); a 401 from an
// identity-aware proxy in front of it carries the proxy's challenge instead.
const resp401 = () => ({
  status: 401,
  ok: false,
  headers: new Headers({ "WWW-Authenticate": 'Bearer realm="codeg"' }),
  json: async () => ({}),
})
const proxy401 = () => ({
  status: 401,
  ok: false,
  headers: new Headers({
    "WWW-Authenticate":
      'Cloudflare-Access resource_metadata="https://example.test/.well-known/x"',
  }),
  json: async () => ({}),
})

describe("WebTransport connection state machine", () => {
  it("starts connected and the first __ready__ does not fire reconnect callbacks", () => {
    const t = new WebTransport("http://localhost")
    const onReconnect = vi.fn()
    const onReady = vi.fn()
    t.onReconnect(onReconnect)
    t.onReady(onReady)
    expect(t.getConnectionSnapshot()).toBe("connected")

    t.eventStream()
    const ws = lastWs()
    ws.open()
    ws.ready()

    expect(t.getConnectionSnapshot()).toBe("connected")
    // First ready = initial connect, not a reconnect.
    expect(onReconnect).not.toHaveBeenCalled()
    expect(onReady).toHaveBeenCalledTimes(1)
  })

  it("treats a dropped socket as reconnecting — never logs out or wipes the token", () => {
    const { t, ws } = connectReady()

    ws.drop()

    expect(t.getConnectionSnapshot()).toBe("reconnecting")
    // The token survives a transient drop (this is the whole point of the fix).
    expect(localStorage.getItem("codeg_token")).toBe("tok")
    // Probe is scheduled on backoff, not fired synchronously.
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("probes /api/health on backoff and reconnects on 200; the 2nd ready fires reconnect callbacks", async () => {
    const { t, ws } = connectReady()
    const onReconnect = vi.fn()
    const onReady = vi.fn()
    t.onReconnect(onReconnect)
    t.onReady(onReady)
    fetchMock.mockResolvedValue(ok200())

    ws.drop()
    await vi.advanceTimersByTimeAsync(1000) // first backoff tick → probe

    expect(fetchMock).toHaveBeenCalledWith(
      "http://localhost/api/health",
      expect.objectContaining({ method: "POST" })
    )
    const ws2 = lastWs()
    expect(ws2).not.toBe(ws) // a fresh socket was opened

    ws2.open()
    ws2.ready()
    expect(t.getConnectionSnapshot()).toBe("connected")
    // Reconnect (2nd ready) refreshes consumer state exactly once.
    expect(onReconnect).toHaveBeenCalledTimes(1)
    expect(onReady).toHaveBeenCalledTimes(1)
  })

  it("enters unauthorized on a 401 probe and stops retrying (token left intact)", async () => {
    const { t, ws } = connectReady()
    fetchMock.mockResolvedValue(resp401())

    ws.drop()
    await vi.advanceTimersByTimeAsync(1000)

    expect(t.getConnectionSnapshot()).toBe("unauthorized")
    // markUnauthorized must NOT clear the token — only the user's "Go to
    // login" action does, so a spurious 401 can't silently wipe a session.
    expect(localStorage.getItem("codeg_token")).toBe("tok")

    const callsSoFar = fetchMock.mock.calls.length
    await vi.advanceTimersByTimeAsync(60_000)
    expect(fetchMock.mock.calls.length).toBe(callsSoFar) // no further probing
  })

  it("stays reconnecting on an unreachable probe and keeps backing off", async () => {
    const { t, ws } = connectReady()
    fetchMock.mockRejectedValue(new TypeError("Failed to fetch"))

    ws.drop()
    await vi.advanceTimersByTimeAsync(1000) // first probe fails
    expect(t.getConnectionSnapshot()).toBe("reconnecting")
    const calls1 = fetchMock.mock.calls.length

    await vi.advanceTimersByTimeAsync(2000) // second backoff tick (2s)
    expect(fetchMock.mock.calls.length).toBeGreaterThan(calls1)
    expect(t.getConnectionSnapshot()).toBe("reconnecting")
  })

  it("reconnectNow() probes immediately without waiting for backoff", async () => {
    const { t, ws } = connectReady()
    fetchMock.mockResolvedValue(ok200())

    ws.drop() // schedules a probe at 1s
    t.reconnectNow() // should fire one now and cancel the scheduled one
    await vi.advanceTimersByTimeAsync(0)

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const ws2 = lastWs()
    ws2.open()
    ws2.ready()
    expect(t.getConnectionSnapshot()).toBe("connected")
  })

  it("de-dupes concurrent probes (a button mash fires a single fetch)", () => {
    const { t, ws } = connectReady()
    // A probe that never settles, so the in-flight guard stays set.
    fetchMock.mockReturnValue(new Promise(() => {}))

    ws.drop()
    t.reconnectNow()
    t.reconnectNow()

    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it("aborts a hung probe at the timeout and resumes reconnecting", async () => {
    const { t, ws } = connectReady()
    fetchMock.mockImplementation(
      (_url: string, opts: { signal: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          opts.signal.addEventListener("abort", () =>
            reject(new DOMException("Aborted", "AbortError"))
          )
        })
    )

    ws.drop()
    await vi.advanceTimersByTimeAsync(1000) // probe starts, fetch hangs
    expect(t.getConnectionSnapshot()).toBe("reconnecting")

    await vi.advanceTimersByTimeAsync(8000) // HEALTH_PROBE_TIMEOUT_MS → abort
    expect(t.getConnectionSnapshot()).toBe("reconnecting") // recovered, not hung
  })

  it("ignores a late onclose after destroy() and schedules nothing", async () => {
    const { t, ws } = connectReady()
    const lateClose = ws.onclose // capture before destroy detaches it

    t.destroy()
    lateClose?.() // simulate the browser's async close landing post-destroy

    expect(t.getConnectionSnapshot()).toBe("connected") // guard short-circuits
    await vi.advanceTimersByTimeAsync(60_000)
    expect(fetchMock).not.toHaveBeenCalled() // no backoff was scheduled
  })

  it("notifies subscribers on state change and stops after unsubscribe", () => {
    const { t, ws } = connectReady()
    const listener = vi.fn()
    const unsub = t.subscribeConnection(listener)

    ws.drop()
    expect(listener).toHaveBeenCalledTimes(1) // connected → reconnecting

    unsub()
    t.reconnectNow() // would transition, but we're unsubscribed
    expect(listener).toHaveBeenCalledTimes(1)
  })

  it("ignores a probe that resolves 200 after a definitive 401 (no resurrection)", async () => {
    const { t, ws } = connectReady()
    let resolveProbe: (v: unknown) => void = () => {}
    fetchMock.mockReturnValue(
      new Promise((resolve) => {
        resolveProbe = resolve
      })
    )

    ws.drop()
    await vi.advanceTimersByTimeAsync(1000) // probe starts, stays pending
    expect(t.getConnectionSnapshot()).toBe("reconnecting")

    // A definitive 401 arrives via another path while the probe is in flight.
    t.markUnauthorized()
    expect(t.getConnectionSnapshot()).toBe("unauthorized")

    // The stale probe now resolves 200 — it must NOT reopen the socket.
    resolveProbe(ok200())
    await vi.advanceTimersByTimeAsync(0)
    expect(t.getConnectionSnapshot()).toBe("unauthorized")
    expect(MockWebSocket.instances).toHaveLength(1) // no second socket opened

    const calls = fetchMock.mock.calls.length
    await vi.advanceTimersByTimeAsync(60_000)
    expect(fetchMock.mock.calls.length).toBe(calls) // no further probing
  })

  it("treats a token cleared between probe and reconnect as unauthorized", async () => {
    const { t, ws } = connectReady()
    // The probe succeeds, but the token is gone by the time connectWs runs
    // (e.g. a logout in another tab landed mid-probe).
    fetchMock.mockImplementation(async () => {
      localStorage.removeItem("codeg_token")
      return ok200()
    })

    ws.drop()
    await vi.advanceTimersByTimeAsync(1000)

    // Must not dead-end in "reconnecting" with no socket and no timer.
    expect(t.getConnectionSnapshot()).toBe("unauthorized")
  })

  it("enters reconnecting when the very first connect fails (server unreachable at load)", () => {
    const t = new WebTransport("http://localhost")
    t.eventStream() // opens the socket
    const ws = lastWs()

    ws.drop() // closes before it ever opened or readied
    expect(t.getConnectionSnapshot()).toBe("reconnecting")
    expect(localStorage.getItem("codeg_token")).toBe("tok") // token preserved
  })

  it("sends X-Requested-With on health probes so a proxy answers 401, not a redirect", async () => {
    const { ws } = connectReady()
    fetchMock.mockResolvedValue(ok200())

    ws.drop()
    await vi.advanceTimersByTimeAsync(1000)

    const [, init] = fetchMock.mock.calls[0]
    expect(init.headers).toMatchObject({
      Authorization: "Bearer tok",
      "X-Requested-With": "XMLHttpRequest",
    })
  })

  it("enters proxyUnauthorized on a 401 without Codeg's challenge, keeps the token, stops retrying", async () => {
    const { t, ws } = connectReady()
    fetchMock.mockResolvedValue(proxy401())

    ws.drop()
    await vi.advanceTimersByTimeAsync(1000)

    expect(t.getConnectionSnapshot()).toBe("proxyUnauthorized")
    // The Codeg token is still valid; only the proxy's session expired.
    expect(localStorage.getItem("codeg_token")).toBe("tok")

    const callsSoFar = fetchMock.mock.calls.length
    await vi.advanceTimersByTimeAsync(60_000)
    expect(fetchMock.mock.calls.length).toBe(callsSoFar)
  })
})

describe("WebTransport.call", () => {
  it("sends X-Requested-With alongside the bearer token", async () => {
    const t = new WebTransport("http://localhost")
    fetchMock.mockResolvedValue({
      status: 200,
      ok: true,
      text: async () => "{}",
    })

    await t.call("list_things")

    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe("http://localhost/api/list_things")
    expect(init.headers).toMatchObject({
      Authorization: "Bearer tok",
      "X-Requested-With": "XMLHttpRequest",
    })
  })

  it("states the timeout it waits for in a header", async () => {
    const t = new WebTransport("http://localhost")
    fetchMock.mockResolvedValue({
      status: 200,
      ok: true,
      text: async () => "{}",
    })

    await t.call("quick")
    await t.call("slow", {}, { timeoutMs: 16 * 60_000 })

    expect(fetchMock.mock.calls[0][1].headers).toMatchObject({
      "x-codeg-timeout-ms": "60000",
    })
    expect(fetchMock.mock.calls[1][1].headers).toMatchObject({
      "x-codeg-timeout-ms": String(16 * 60_000),
    })
  })

  /** A token typed to confirm one action: only that request carries it,
   *  and nothing keeps it. */
  it("sends a confirming token on that one call only, without storing it", async () => {
    const t = new WebTransport("http://localhost")
    fetchMock.mockResolvedValue({
      status: 200,
      ok: true,
      text: async () => "{}",
    })

    await t.call("relay_set_srn_enabled", {}, { authToken: "shared" })
    await t.call("relay_get_status")

    expect(fetchMock.mock.calls[0][1].headers).toMatchObject({
      Authorization: "Bearer shared",
    })
    expect(fetchMock.mock.calls[1][1].headers).toMatchObject({
      Authorization: "Bearer tok",
    })
    expect(localStorage.getItem("codeg_token")).toBe("tok")
  })

  /** A wrong typed token is the person's typo, not a lost session. */
  it("fails a confirming call the server refuses without signing the browser out", async () => {
    const t = new WebTransport("http://localhost")
    fetchMock.mockResolvedValueOnce(resp401())
    await expect(
      t.call("relay_set_srn_enabled", {}, { authToken: "wrong" })
    ).rejects.toMatchObject({ detail: "auth_token_rejected" })
    expect(t.getConnectionSnapshot()).toBe("connected")
    expect(localStorage.getItem("codeg_token")).toBe("tok")
  })

  it("classifies a 401 by its challenge: Codeg's → unauthorized, a proxy's → proxyUnauthorized", async () => {
    const codeg = new WebTransport("http://localhost")
    fetchMock.mockResolvedValueOnce(resp401())
    await expect(codeg.call("x")).rejects.toThrow("Unauthorized")
    expect(codeg.getConnectionSnapshot()).toBe("unauthorized")

    const proxied = new WebTransport("http://localhost")
    fetchMock.mockResolvedValueOnce(proxy401())
    await expect(proxied.call("x")).rejects.toThrow("Unauthorized")
    expect(proxied.getConnectionSnapshot()).toBe("proxyUnauthorized")
  })

  it("aborts the request when the caller cancels it, rejecting with the cancel, not a timeout", async () => {
    const t = new WebTransport("http://localhost")
    let requestSignal: AbortSignal | undefined
    fetchMock.mockImplementation(
      (_url: string, opts: { signal: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          requestSignal = opts.signal
          opts.signal.addEventListener("abort", () =>
            reject(new DOMException("Aborted", "AbortError"))
          )
        })
    )
    const controller = new AbortController()
    const pending = t.call("extensions_logs", {}, { signal: controller.signal })
    const outcome = pending.catch((error: unknown) => error)
    await vi.advanceTimersByTimeAsync(0)
    expect(requestSignal?.aborted).toBe(false)

    controller.abort()
    const error = await outcome
    expect(requestSignal?.aborted).toBe(true)
    // The cancel's own reason, not "Request timed out".
    expect(error).toMatchObject({ name: "AbortError" })

    // Cancelled before it was sent: nothing is sent.
    const early = new AbortController()
    early.abort()
    await expect(
      t.call("extensions_logs", {}, { signal: early.signal })
    ).rejects.toMatchObject({ name: "AbortError" })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})

describe("WebTransport signed in through a proxy (no token)", () => {
  beforeEach(() => {
    localStorage.removeItem("codeg_token")
    localStorage.setItem("codeg_proxy_auth", "1")
  })

  it("opens the event socket without a token protocol", () => {
    const t = new WebTransport("http://localhost")
    t.eventStream()
    expect(MockWebSocket.instances).toHaveLength(1)
    expect(lastWs().protocols).toEqual(["codeg-events"])
  })

  it("calls the API without an Authorization header", async () => {
    const t = new WebTransport("http://localhost")
    fetchMock.mockResolvedValue({
      status: 200,
      ok: true,
      text: async () => "{}",
    })
    await t.call("list_things")
    const [, init] = fetchMock.mock.calls[0]
    expect(init.headers).not.toHaveProperty("Authorization")
  })

  it("probes health after a drop instead of declaring the session gone", async () => {
    const { t, ws } = connectReady()
    fetchMock.mockResolvedValue(ok200())
    ws.drop()
    await vi.advanceTimersByTimeAsync(1000)
    expect(fetchMock).toHaveBeenCalled()
    expect(t.getConnectionSnapshot()).toBe("reconnecting")
  })

  it("treats any 401 as the proxy's: a reload is the only way back in", async () => {
    const { t, ws } = connectReady()
    fetchMock.mockResolvedValue(resp401())
    ws.drop()
    await vi.advanceTimersByTimeAsync(1000)
    expect(t.getConnectionSnapshot()).toBe("proxyUnauthorized")
  })
})

// A browser that opens the workspace directly (a bookmark, a restored tab)
// holds neither a token nor the proxy mark, though a proxy in front of the
// server may already vouch for it: HTTP calls then succeed without either,
// so only asking the server can tell whether to open the event socket.
describe("WebTransport opened without any credential", () => {
  beforeEach(() => {
    localStorage.removeItem("codeg_token")
    localStorage.removeItem("codeg_proxy_auth")
  })

  it("asks the server, and opens the socket once a proxy admits the browser", async () => {
    fetchMock.mockResolvedValue(ok200())
    const t = new WebTransport("http://localhost")
    const handler = vi.fn()
    let resolved = false
    const subscribed = t.subscribe("folders", handler).then(() => {
      resolved = true
    })
    await vi.advanceTimersByTimeAsync(0)

    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe("/api/health")
    expect(init.headers).not.toHaveProperty("Authorization")
    expect(localStorage.getItem("codeg_proxy_auth")).toBe("1")
    expect(MockWebSocket.instances).toHaveLength(1)
    expect(lastWs().protocols).toEqual(["codeg-events"])

    // subscribe() still resolves only once the server-side receiver is in.
    lastWs().open()
    await vi.advanceTimersByTimeAsync(0)
    expect(resolved).toBe(false)
    lastWs().ready()
    await subscribed
    expect(resolved).toBe(true)
    lastWs().onmessage?.({
      data: JSON.stringify({ channel: "folders", payload: 1 }),
    })
    expect(handler).toHaveBeenCalledWith(1)
  })

  it("changes nothing when the server wants a token, and asks only once", async () => {
    fetchMock.mockResolvedValue(resp401())
    const t = new WebTransport("http://localhost")
    t.eventStream()
    await vi.advanceTimersByTimeAsync(0)
    await t.subscribe("folders", () => {})
    await vi.advanceTimersByTimeAsync(60_000)

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(MockWebSocket.instances).toHaveLength(0)
    // No dialog: on the login page there is nothing to sign back in to.
    expect(t.getConnectionSnapshot()).toBe("connected")
    expect(localStorage.getItem("codeg_proxy_auth")).toBeNull()
  })

  it("asks again, quietly, while the server cannot be reached", async () => {
    fetchMock
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockResolvedValue(ok200())
    const t = new WebTransport("http://localhost")
    t.eventStream()
    await vi.advanceTimersByTimeAsync(0)
    expect(MockWebSocket.instances).toHaveLength(0)
    expect(t.getConnectionSnapshot()).toBe("connected")

    await vi.advanceTimersByTimeAsync(1000)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(MockWebSocket.instances).toHaveLength(1)
  })

  it("stops asking once destroyed", async () => {
    fetchMock.mockRejectedValue(new TypeError("Failed to fetch"))
    const t = new WebTransport("http://localhost")
    t.eventStream()
    await vi.advanceTimersByTimeAsync(0)
    t.destroy()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})

describe("WebTransport keepalive, lag resync, wakeup, and proxy auth", () => {
  it("sends ping every 20s and stays connected while pong frames arrive", async () => {
    const { t, ws } = connectReady()

    await vi.advanceTimersByTimeAsync(20_000)
    expect(ws.sent).toContain(JSON.stringify({ action: "ping" }))
    ws.onmessage?.({ data: JSON.stringify({ type: "pong" }) })

    await vi.advanceTimersByTimeAsync(20_000)
    expect(
      ws.sent.filter((f) => f === JSON.stringify({ action: "ping" }))
    ).toHaveLength(2)
    ws.onmessage?.({ data: JSON.stringify({ type: "pong" }) })

    await vi.advanceTimersByTimeAsync(20_000)
    expect(t.getConnectionSnapshot()).toBe("connected")
    expect(fetchMock).not.toHaveBeenCalled()
    t.destroy()
  })

  it("tears down a silent socket at 55s and probes /api/health to reconnect", async () => {
    const { t, ws } = connectReady()
    const onReconnect = vi.fn()
    t.onReconnect(onReconnect)
    fetchMock.mockResolvedValue(ok200())

    await vi.advanceTimersByTimeAsync(55_000)

    expect(ws.readyState).toBe(MockWebSocket.CLOSED)
    expect(fetchMock).toHaveBeenCalledWith(
      "http://localhost/api/health",
      expect.objectContaining({ method: "POST", redirect: "manual" })
    )
    const ws2 = lastWs()
    expect(ws2).not.toBe(ws)
    ws2.open()
    ws2.ready()
    expect(t.getConnectionSnapshot()).toBe("connected")
    expect(onReconnect).toHaveBeenCalledTimes(1)
    t.destroy()
  })

  it("fires reconnect callbacks on __lagged__ without dropping the socket", () => {
    const { t, ws } = connectReady()
    const onReconnect = vi.fn()
    t.onReconnect(onReconnect)

    ws.onmessage?.({
      data: JSON.stringify({ channel: "__lagged__", payload: null }),
    })

    expect(onReconnect).toHaveBeenCalledTimes(1)
    expect(t.getConnectionSnapshot()).toBe("connected")
    expect(ws.readyState).toBe(MockWebSocket.OPEN)
    t.destroy()
  })

  it("bypasses long backoff immediately on online / visibility wakeup while reconnecting", async () => {
    const { t, ws } = connectReady()
    fetchMock.mockRejectedValue(new TypeError("offline"))

    ws.drop()
    await vi.advanceTimersByTimeAsync(1_000) // fail 1 -> schedules 2s
    await vi.advanceTimersByTimeAsync(2_000) // fail 2 -> schedules 4s
    await vi.advanceTimersByTimeAsync(4_000) // fail 3 -> schedules 8s
    expect(t.getConnectionSnapshot()).toBe("reconnecting")
    const callsBeforeWake = fetchMock.mock.calls.length

    fetchMock.mockResolvedValue(ok200())
    window.dispatchEvent(new Event("online"))
    await vi.advanceTimersByTimeAsync(0)

    expect(fetchMock.mock.calls.length).toBe(callsBeforeWake + 1)
    const ws2 = lastWs()
    ws2.open()
    ws2.ready()
    expect(t.getConnectionSnapshot()).toBe("connected")
    t.destroy()
  })

  it("probes an OPEN socket quiet >10s on visibilitychange and tears down if no frame arrives in 8s", async () => {
    const { t, ws } = connectReady()
    fetchMock.mockResolvedValue(ok200())

    await vi.advanceTimersByTimeAsync(15_000)
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    })
    document.dispatchEvent(new Event("visibilitychange"))

    expect(ws.sent).toContain(JSON.stringify({ action: "ping" }))
    // Still waiting before 8s elapses (Tailscale DERP / mobile wake latency).
    await vi.advanceTimersByTimeAsync(5_000)
    expect(ws.readyState).toBe(MockWebSocket.OPEN)
    // No pong arrives within 8s (half-open Tailscale / mobile socket).
    await vi.advanceTimersByTimeAsync(3_000)

    expect(ws.readyState).toBe(MockWebSocket.CLOSED)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const ws2 = lastWs()
    expect(ws2).not.toBe(ws)
    ws2.open()
    ws2.ready()
    expect(t.getConnectionSnapshot()).toBe("connected")
    t.destroy()
  })

  it("keeps an OPEN socket alive on visibilitychange when pong arrives within 8s", async () => {
    const { t, ws } = connectReady()

    await vi.advanceTimersByTimeAsync(15_000)
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    })
    document.dispatchEvent(new Event("visibilitychange"))
    expect(ws.sent).toContain(JSON.stringify({ action: "ping" }))

    await vi.advanceTimersByTimeAsync(6_000)
    ws.onmessage?.({ data: JSON.stringify({ type: "pong" }) })
    await vi.advanceTimersByTimeAsync(8_000)

    expect(ws.readyState).toBe(MockWebSocket.OPEN)
    expect(t.getConnectionSnapshot()).toBe("connected")
    expect(fetchMock).not.toHaveBeenCalled()
    t.destroy()
  })

  it("does not tear down a CONNECTING reconnect socket on non-force reconnectNow", async () => {
    const { t, ws } = connectReady()
    fetchMock.mockResolvedValue(ok200())

    ws.drop()
    await vi.advanceTimersByTimeAsync(1_000)
    const ws2 = lastWs()
    expect(ws2).not.toBe(ws)
    expect(ws2.readyState).toBe(MockWebSocket.CONNECTING)

    t.reconnectNow()
    expect(ws2.readyState).toBe(MockWebSocket.CONNECTING)
    expect(fetchMock).toHaveBeenCalledTimes(1)

    t.reconnectNow({ force: true })
    expect(ws2.readyState).toBe(MockWebSocket.CLOSED)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    t.destroy()
  })

  it("defers silence timeout while document is hidden and probes on return to visible", async () => {
    const { t, ws } = connectReady()
    fetchMock.mockResolvedValue(ok200())
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "hidden",
    })

    await vi.advanceTimersByTimeAsync(60_000)
    expect(ws.readyState).toBe(MockWebSocket.OPEN)
    expect(t.getConnectionSnapshot()).toBe("connected")

    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    })
    document.dispatchEvent(new Event("visibilitychange"))
    expect(ws.sent).toContain(JSON.stringify({ action: "ping" }))

    await vi.advanceTimersByTimeAsync(8_000)
    expect(ws.readyState).toBe(MockWebSocket.CLOSED)
    expect(t.getConnectionSnapshot()).toBe("reconnecting")
    t.destroy()
  })

  it("marks proxyUnauthorized on HTTP 403 when proxy-authenticated or on opaqueredirect", async () => {
    localStorage.removeItem("codeg_token")
    localStorage.setItem("codeg_proxy_auth", "1")
    const { t, ws } = connectReady()
    fetchMock.mockResolvedValue({
      status: 403,
      ok: false,
      headers: new Headers(),
      json: async () => ({}),
    })

    ws.drop()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(t.getConnectionSnapshot()).toBe("proxyUnauthorized")
    t.destroy()

    localStorage.setItem("codeg_token", "tok")
    const { t: t2, ws: ws2 } = connectReady()
    fetchMock.mockResolvedValue({
      type: "opaqueredirect",
      status: 0,
      ok: false,
      headers: new Headers(),
      json: async () => ({}),
    })
    ws2.drop()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(t2.getConnectionSnapshot()).toBe("proxyUnauthorized")
    t2.destroy()
  })
})

describe("WebTransport while the device token is exchanged", () => {
  afterEach(() => {
    pendingExchange.current = null
  })

  it("starts the ready bound only once the exchange settles", async () => {
    let settle!: () => void
    pendingExchange.current = new Promise<void>((resolve) => {
      settle = () => {
        pendingExchange.current = null
        resolve()
      }
    })
    const t = new WebTransport("http://localhost")
    let subscribed = false
    void t
      .subscribe("evt", () => {})
      .then(() => {
        subscribed = true
      })

    // Longer than the ready bound: still waiting, and no socket yet.
    await vi.advanceTimersByTimeAsync(10_000)
    expect(MockWebSocket.instances).toHaveLength(0)
    expect(subscribed).toBe(false)

    settle()
    await vi.advanceTimersByTimeAsync(0)
    const ws = lastWs()
    expect(ws).toBeDefined()
    await vi.advanceTimersByTimeAsync(4_000)
    expect(subscribed).toBe(false)

    ws.open()
    ws.ready()
    await vi.advanceTimersByTimeAsync(0)
    expect(subscribed).toBe(true)
    t.destroy()
  })
})

describe("WebTransport recovery coalescing, body timeout, and jitter", () => {
  it("coalesces bursts of __lagged__ frames into one leading and one trailing recovery", async () => {
    const { t, ws } = connectReady()
    const onReconnect = vi.fn()
    t.onReconnect(onReconnect)

    ws.onmessage?.({
      data: JSON.stringify({ channel: "__lagged__", payload: null }),
    })
    ws.onmessage?.({
      data: JSON.stringify({ channel: "__lagged__", payload: null }),
    })
    ws.onmessage?.({
      data: JSON.stringify({ channel: "__lagged__", payload: null }),
    })

    expect(onReconnect).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(1_999)
    expect(onReconnect).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(1)
    expect(onReconnect).toHaveBeenCalledTimes(2)
    t.destroy()
  })

  it("times out if response body reading hangs after headers arrive", async () => {
    const t = new WebTransport("http://localhost")
    fetchMock.mockResolvedValue({
      status: 200,
      ok: true,
      headers: new Headers(),
      text: () => new Promise<string>(() => {}),
    })

    const pending = t.call("list_all_conversations", {}, { timeoutMs: 500 })
    const assertion = expect(pending).rejects.toThrow("Request timed out")
    await vi.advanceTimersByTimeAsync(500)
    await assertion
    t.destroy()
  })

  it("applies bounded downward jitter to reconnect backoff", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0)
    const { t, ws } = connectReady()
    fetchMock.mockResolvedValue(ok200())

    ws.drop()
    await vi.advanceTimersByTimeAsync(799)
    expect(fetchMock).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(1)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    t.destroy()
  })
})
