import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { QueuedMessage } from "@/hooks/use-message-queue"
import type { PromptInputBlock } from "@/lib/types"
import {
  isOnRecord,
  sentBefore,
  type UnsentPrompt,
} from "@/lib/waiting-prompts"

const backend = vi.hoisted(() => ({
  remote: null as number | null,
  address: "https://codeg.example",
  embedded: false,
  desktop: true,
}))
vi.mock("@/lib/relay/embedded", async (orig) => ({
  ...(await orig<typeof import("@/lib/relay/embedded")>()),
  isRelayEmbedded: () => backend.embedded,
}))
vi.mock("@/lib/transport", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/transport")>()),
  getActiveRemoteConnectionId: () => backend.remote,
  getServerBaseUrl: () => backend.address,
  isDesktop: () => backend.desktop,
}))

type Store = typeof import("@/stores/unsent-prompts-store")

/** `navigator.locks` as every page of the browser sees it: the locks held,
 *  and what to call when one is given back. */
let held: Map<string, (() => void)[]>

function release(name: string): void {
  const waiting = held.get(name) ?? []
  held.delete(name)
  waiting.forEach((next) => next())
}

function installLocks(): void {
  held = new Map()
  const request = async (name: string, ...rest: unknown[]) => {
    const act = rest[rest.length - 1] as (lock: unknown) => unknown
    const options = (rest.length > 1 ? rest[0] : {}) as LockOptions
    // Granted later, as by the browser.
    await Promise.resolve()
    let line = held.get(name)
    while (line) {
      const waiting = line
      await new Promise<void>((resolve, reject) => {
        waiting.push(resolve)
        options.signal?.addEventListener("abort", () =>
          reject(new DOMException("aborted", "AbortError"))
        )
      })
      line = held.get(name)
    }
    held.set(name, [])
    try {
      return await act({ name })
    } finally {
      release(name)
    }
  }
  Object.defineProperty(navigator, "locks", {
    value: { request },
    configurable: true,
  })
}

/** `BroadcastChannel` between the pages that are open. */
const channels = new Set<Channel>()
class Channel {
  onmessage: ((event: { data: unknown }) => void) | null = null
  constructor() {
    channels.add(this)
  }
  postMessage(data: unknown): void {
    for (const other of channels) {
      if (other === this) continue
      queueMicrotask(() => {
        if (channels.has(other)) other.onmessage?.({ data })
      })
    }
  }
  close(): void {
    channels.delete(this)
  }
}

type Page = Store & { close: () => void }

/** Another window: the same storage, its own copy of the modules. A view of a
 *  conversation is open in it, so it has asked for left messages once. */
async function openPage(): Promise<Page> {
  const locksBefore = new Set(held.keys())
  const channelsBefore = new Set(channels)
  vi.resetModules()
  const store = await import("@/stores/unsent-prompts-store")
  await store.adoptLeftPrompts(1)
  const locks = [...held.keys()].filter((name) => !locksBefore.has(name))
  const own = [...channels].filter((channel) => !channelsBefore.has(channel))
  return {
    ...store,
    // The browser takes a page's locks back however the page goes.
    close: () => {
      locks.forEach(release)
      own.forEach((channel) => channel.close())
    },
  }
}

/** Adopts what is left for conversation 5, and doesn't wait for real until it
 *  is clear that a page goes on. */
async function adopt(page: Page): Promise<void> {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
  const adopting = page.adoptLeftPrompts(5)
  await vi.advanceTimersByTimeAsync(1000)
  vi.useRealTimers()
  await adopting
}

function queuedMessage(
  id: string,
  blocks: PromptInputBlock[] = [{ type: "text", text: id }]
): QueuedMessage {
  return { id, draft: { blocks, displayText: id }, modeId: null }
}

function listed(page: Store, owner: Parameters<Store["selectUnsent"]>[1] = 5) {
  return page.selectUnsent(page.useUnsentPromptsStore.getState(), owner)
}

const ids = (page: Store) => listed(page).map((prompt) => prompt.opId)

function storedKeys(): string[] {
  return Object.keys(localStorage).filter((key) =>
    key.startsWith("codeg:queue:")
  )
}

const PICTURE = {
  type: "image" as const,
  data: "x".repeat(4000),
  mime_type: "image/png",
}

/** A storage with room for `chars` in one value. */
function limitStorage(chars: number): void {
  const setItem = Storage.prototype.setItem
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
    this: Storage,
    key: string,
    value: string
  ) {
    if (value.length > chars) {
      throw new DOMException("full", "QuotaExceededError")
    }
    setItem.call(this, key, value)
  })
}

beforeEach(() => {
  localStorage.clear()
  channels.clear()
  vi.stubGlobal("BroadcastChannel", Channel)
  backend.remote = null
  backend.address = "https://codeg.example"
  backend.embedded = false
  backend.desktop = true
  installLocks()
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  Reflect.deleteProperty(navigator, "locks")
})

describe("what a page that is gone left", () => {
  it("restored_rows_never_autosend", async () => {
    const first = await openPage()
    first.setQueuedPrompts(5, [queuedMessage("a"), queuedMessage("b")])
    first.close()

    const second = await openPage()
    await second.adoptLeftPrompts(5)

    expect(ids(second)).toEqual(["a", "b"])
    expect(listed(second)[0]).toMatchObject({
      draft: { displayText: "a" },
      delivery: "not_sent",
    })
    // The queue is what goes out by itself.
    const state = second.useUnsentPromptsStore.getState()
    expect(second.selectQueued(state, 5)).toEqual([])
  })

  it("live_window_rows_are_not_adopted", async () => {
    const first = await openPage()
    first.setQueuedPrompts(5, [queuedMessage("a")])

    const second = await openPage()
    await adopt(second)
    expect(ids(second)).toEqual([])

    first.close()
    await second.adoptLeftPrompts(5)
    expect(ids(second)).toEqual(["a"])
  })

  it("is waited for when the page is still going as its reload opens", async () => {
    const first = await openPage()
    first.setQueuedPrompts(5, [queuedMessage("a")])

    const reloaded = await openPage()
    const adopting = reloaded.adoptLeftPrompts(5)
    expect(ids(reloaded)).toEqual([])
    first.close()
    await adopting
    expect(ids(reloaded)).toEqual(["a"])
  })

  it("two_windows_adopt_once", async () => {
    const first = await openPage()
    first.setQueuedPrompts(5, [queuedMessage("a")])
    first.close()

    const second = await openPage()
    const third = await openPage()
    await Promise.all([second.adoptLeftPrompts(5), third.adoptLeftPrompts(5)])

    expect([...ids(second), ...ids(third)]).toEqual(["a"])
    expect(storedKeys()).toHaveLength(1)
  })

  it("is listed once after a crash while it was taken over", async () => {
    const first = await openPage()
    first.setQueuedPrompts(5, [queuedMessage("a")])
    first.close()
    // The second page stores the message and goes before the old list does.
    const second = await openPage()
    const removeItem = vi
      .spyOn(Storage.prototype, "removeItem")
      .mockImplementation(() => {})
    await second.adoptLeftPrompts(5)
    removeItem.mockRestore()
    second.close()
    expect(storedKeys()).toHaveLength(2)

    const third = await openPage()
    await third.adoptLeftPrompts(5)
    expect(ids(third)).toEqual(["a"])
    expect(storedKeys()).toHaveLength(1)
  })

  it("rows_are_scoped_to_the_backend", async () => {
    backend.remote = 3
    const remote = await openPage()
    remote.setQueuedPrompts(5, [queuedMessage("a")])
    remote.close()

    backend.remote = null
    const local = await openPage()
    await local.adoptLeftPrompts(5)
    expect(ids(local)).toEqual([])

    backend.remote = 3
    // The saved connection points at another server by now.
    backend.address = "https://other.example"
    const moved = await openPage()
    await moved.adoptLeftPrompts(5)
    expect(ids(moved)).toEqual([])

    backend.address = "https://codeg.example"
    const again = await openPage()
    await again.adoptLeftPrompts(5)
    expect(ids(again)).toEqual(["a"])
  })

  it("is dropped after a month", async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(new Date("2026-11-01T00:00:00Z"))
    const first = await openPage()
    first.setQueuedPrompts(5, [queuedMessage("a")])
    first.close()

    vi.setSystemTime(new Date("2026-12-02T00:00:00Z"))
    const second = await openPage()
    await second.adoptLeftPrompts(5)
    expect(ids(second)).toEqual([])
    expect(storedKeys()).toEqual([])
  })

  it("goes with its deleted conversation", async () => {
    const first = await openPage()
    first.setQueuedPrompts(5, [queuedMessage("a")])
    first.setQueuedPrompts(55, [queuedMessage("other")])
    first.close()

    const second = await openPage()
    second.forgetPrompts(5)
    await second.adoptLeftPrompts(5)
    await second.adoptLeftPrompts(55)
    expect(ids(second)).toEqual([])
    expect(listed(second, 55)).toHaveLength(1)
  })
})

describe("a message that was on its way as its page went", () => {
  const DAY = 24 * 60 * 60 * 1000
  const onItsWay = (sentAt: number) => ({
    opId: "a",
    draft: queuedMessage("a").draft,
    modeId: null,
    sentAt,
    afterTurn: null,
  })

  it("is to be asked about, and is never sent by itself", async () => {
    const sentAt = Date.now() - 1000
    const first = await openPage()
    first.noteSentPrompt(5, onItsWay(sentAt))
    first.close()

    const second = await openPage()
    await second.adoptLeftPrompts(5)
    expect(listed(second)).toMatchObject([
      { opId: "a", delivery: "unconfirmed", sentAt, asking: true },
    ])
    const state = second.useUnsentPromptsStore.getState()
    expect(second.selectQueued(state, 5)).toEqual([])
    expect(second.selectSent(state, 5)).toEqual([])
    second.close()

    // The next page asks for itself.
    const third = await openPage()
    await third.adoptLeftPrompts(5)
    expect(listed(third)).toMatchObject([{ opId: "a", sentAt, asking: true }])
  })

  it("keeps the original unconfirmed send when the receiving list cannot fit", async () => {
    const sentAt = Date.now() - 1000
    const first = await openPage()
    first.noteSentPrompt(5, onItsWay(sentAt))
    first.close()
    const [oldKey] = storedKeys()
    const original = localStorage.getItem(oldKey)
    expect(original).toBeTruthy()

    limitStorage(2000)
    const second = await openPage()
    second.setQueuedPrompts(5, [
      queuedMessage("huge", [{ type: "text", text: "x".repeat(4000) }]),
    ])
    await second.adoptLeftPrompts(5)
    expect(ids(second)).toContain("a")
    expect(localStorage.getItem(oldKey)).toBe(original)
    second.close()

    const reloaded = await openPage()
    await reloaded.adoptLeftPrompts(5)
    expect(listed(reloaded)).toMatchObject([
      { opId: "a", delivery: "unconfirmed", sentAt, asking: true },
    ])
    expect(
      reloaded.selectQueued(reloaded.useUnsentPromptsStore.getState(), 5)
    ).toEqual([])
    expect(localStorage.getItem(oldKey)).toBeNull()
  })

  it("belongs to its window as long as that one lives", async () => {
    const first = await openPage()
    first.noteSentPrompt(5, onItsWay(Date.now()))
    const second = await openPage()
    await adopt(second)
    expect(ids(second)).toEqual([])
  })

  it("can't be asked about once the record of it is gone", async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    const sentAt = Date.now()
    const first = await openPage()
    first.noteSentPrompt(5, onItsWay(sentAt))
    // Another message saves the list again.
    vi.setSystemTime(sentAt + 29 * DAY)
    first.setQueuedPrompts(5, [queuedMessage("b")])
    first.close()

    vi.setSystemTime(sentAt + 31 * DAY)
    const second = await openPage()
    await second.adoptLeftPrompts(5)
    expect(ids(second)).toEqual(["a", "b"])
    expect(listed(second)[0].asking).toBeUndefined()
    expect(isOnRecord(listed(second)[0])).toBe(false)
  })

  it("goes again under its id, unless nobody can say what became of it", () => {
    const sentAt = Date.now()
    const prompt: UnsentPrompt = {
      opId: "a",
      draft: queuedMessage("a").draft,
      modeId: null,
      delivery: "not_sent",
      sentAt,
      reason: null,
    }
    expect(sentBefore(prompt)).toEqual({ opId: "a", sentAt })
    expect(sentBefore({ ...prompt, delivery: "unconfirmed" })).toEqual({
      opId: "a",
      sentAt,
    })
    expect(sentBefore({ ...prompt, delivery: "unknown" })).toBeUndefined()
    expect(sentBefore({ ...prompt, sentAt: undefined })).toBeUndefined()
    const old = sentAt - 31 * DAY
    expect(sentBefore({ ...prompt, sentAt: old })).toBeUndefined()
  })
})

describe("without Web Locks", () => {
  beforeEach(() => {
    Reflect.deleteProperty(navigator, "locks")
  })

  it("takes over only from a page that doesn't answer", async () => {
    const first = await openPage()
    first.setQueuedPrompts(5, [queuedMessage("a")])

    // A duplicated tab, say.
    const second = await openPage()
    await adopt(second)
    expect(ids(second)).toEqual([])

    // Crashed: nothing was heard of its end.
    first.close()
    await adopt(second)
    expect(ids(second)).toEqual(["a"])
  })

  it("two_windows_adopt_once", async () => {
    const first = await openPage()
    first.setQueuedPrompts(5, [queuedMessage("a")])
    first.close()

    const second = await openPage()
    const third = await openPage()
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    const adopting = [second.adoptLeftPrompts(5), third.adoptLeftPrompts(5)]
    await vi.advanceTimersByTimeAsync(1000)
    await Promise.all(adopting)
    expect([...ids(second), ...ids(third)]).toEqual(["a"])
  })
})

describe("what is stored", () => {
  it("holds a message only until it is sent or dropped", async () => {
    const page = await openPage()
    page.setQueuedPrompts(5, [queuedMessage("a")])
    expect(storedKeys()).toHaveLength(1)
    page.setQueuedPrompts(5, [])
    expect(storedKeys()).toEqual([])

    page.setQueuedPrompts(5, [queuedMessage("b")])
    page.setQueueAside(5)
    expect(ids(page)).toEqual(["b"])
    page.removeUnsentPrompt(5, "b")
    expect(storedKeys()).toEqual([])
  })

  it("follows a draft into its conversation", async () => {
    const first = await openPage()
    first.setQueuedPrompts("draft:new-1", [queuedMessage("a")])
    first.moveWaitingPrompts("draft:new-1", 5)
    expect(storedKeys()).toHaveLength(1)
    first.close()

    const second = await openPage()
    await second.adoptLeftPrompts(5)
    expect(ids(second)).toEqual(["a"])
  })

  it("releases an intact source after a later save or dismissal, even after quota failure", async () => {
    const first = await openPage()
    first.setQueuedPrompts(5, [queuedMessage("a")])
    first.close()
    const [oldKey] = storedKeys()
    const second = await openPage()
    limitStorage(0)
    await second.adoptLeftPrompts(5)
    expect(localStorage.getItem(oldKey)).toBeTruthy()
    vi.restoreAllMocks()
    second.setQueuedPrompts(5, [queuedMessage("b")])
    expect(localStorage.getItem(oldKey)).toBeNull()
    second.removeUnsentPrompt(5, "a")
    second.close()
    const third = await openPage()
    await third.adoptLeftPrompts(5)
    expect(ids(third)).toEqual(["b"])
  })

  it("leaves another window's newer copy untouched on a delayed handover", async () => {
    const first = await openPage()
    first.setQueuedPrompts(5, [queuedMessage("a")])
    first.close()
    const [oldKey] = storedKeys()
    const second = await openPage()
    limitStorage(0)
    await second.adoptLeftPrompts(5)
    vi.restoreAllMocks()
    const replacement = JSON.stringify({ savedAt: Date.now(), rows: [] })
    localStorage.setItem(oldKey, replacement)
    second.removeUnsentPrompt(5, "a")
    expect(localStorage.getItem(oldKey)).toBe(replacement)
  })

  it("does not delete the earlier copy if the same page can no longer write", async () => {
    const page = await openPage()
    page.setQueuedPrompts(5, [queuedMessage("a")])
    const [key] = storedKeys()
    const original = localStorage.getItem(key)
    expect(original).toBeTruthy()
    limitStorage(0)
    page.setQueuedPrompts(5, [queuedMessage("a"), queuedMessage("b")])
    expect(localStorage.getItem(key)).toBe(original)
  })

  it("quota_keeps_the_text", async () => {
    limitStorage(2000)
    const first = await openPage()
    first.setQueuedPrompts(5, [
      queuedMessage("a", [{ type: "text", text: "look at this" }, PICTURE]),
      queuedMessage("b"),
    ])
    first.close()

    const second = await openPage()
    await second.adoptLeftPrompts(5)
    expect(ids(second)).toEqual(["a", "b"])
    expect(listed(second)[0]).toMatchObject({
      draft: { blocks: [{ type: "text", text: "look at this" }] },
      attachmentsLost: true,
    })
    expect(listed(second)[1].attachmentsLost).toBeUndefined()
  })

  it("keeps what was stored when there is no room for more", async () => {
    const first = await openPage()
    first.setQueuedPrompts(5, [queuedMessage("sent"), queuedMessage("a")])
    limitStorage(2000)
    const long = { type: "text" as const, text: "x".repeat(4000) }
    first.setQueuedPrompts(5, [queuedMessage("a"), queuedMessage("b", [long])])
    first.close()

    const second = await openPage()
    await second.adoptLeftPrompts(5)
    expect(ids(second)).toEqual(["a"])
  })

  it("keeps an attachment that has room, or that is a file by name", async () => {
    const first = await openPage()
    first.setQueuedPrompts(5, [queuedMessage("a", [PICTURE])])
    first.close()
    const second = await openPage()
    await second.adoptLeftPrompts(5)
    expect(listed(second)[0].draft.blocks).toEqual([PICTURE])
    second.close()

    // In a browser a picture was uploaded: the backend reads it by its name.
    localStorage.clear()
    backend.desktop = false
    limitStorage(2000)
    const uploaded = { ...PICTURE, uri: "file:///data/uploads/p.png" }
    const third = await openPage()
    third.setQueuedPrompts(5, [queuedMessage("a", [uploaded])])
    third.close()
    const fourth = await openPage()
    await fourth.adoptLeftPrompts(5)
    expect(listed(fourth)[0].draft.blocks).toEqual([{ ...uploaded, data: "" }])
    expect(listed(fourth)[0].attachmentsLost).toBeUndefined()
  })

  it("is nothing when there is no storage: the queue goes on", async () => {
    limitStorage(0)
    const page = await openPage()
    page.setQueuedPrompts(5, [queuedMessage("a")])
    expect(storedKeys()).toEqual([])
    const state = page.useUnsentPromptsStore.getState()
    expect(page.selectQueued(state, 5)).toHaveLength(1)
  })
})

describe("personal queue upgrades", () => {
  it("recovers released v1/v2 entries once, without the server handles or active pages", async () => {
    localStorage.setItem(
      "codeg:message-queue:v1:conv:5",
      JSON.stringify([
        { ...queuedMessage("a"), promptHandle: "old" },
        queuedMessage("a"),
      ])
    )
    const bucket = "codeg:message-queue:v1:local:conv:5::"
    localStorage.setItem(
      bucket + "old",
      JSON.stringify({
        v: 2,
        ownerId: "old",
        updatedAt: Date.now() - 301000,
        items: [queuedMessage("b")],
      })
    )
    localStorage.setItem(
      bucket + "live",
      JSON.stringify({
        v: 2,
        ownerId: "live",
        updatedAt: Date.now(),
        items: [queuedMessage("c")],
      })
    )
    const page = await openPage()
    await adopt(page)
    expect(ids(page).sort()).toEqual(["a", "b"])
    expect(
      listed(page).every(
        (p) => p.delivery === "not_sent" && !("promptHandle" in p)
      )
    ).toBe(true)
    expect(page.selectQueued(page.useUnsentPromptsStore.getState(), 5)).toEqual(
      []
    )
    expect(localStorage.getItem(bucket + "old")).toBeNull()
    expect(localStorage.getItem(bucket + "live")).not.toBeNull()
    page.close()
    const next = await openPage()
    await adopt(next)
    expect(ids(next).sort()).toEqual(["a", "b"])
  })
  it("keeps the relay and temporary surface queues in memory", async () => {
    const page = await openPage()
    page.setQueuedPrompts("draft:surface:demo", [queuedMessage("a")])
    backend.embedded = true
    page.setQueuedPrompts(5, [queuedMessage("b")])
    await adopt(page)
    expect(storedKeys()).toEqual([])
    expect(
      page.selectQueued(page.useUnsentPromptsStore.getState(), 5)[0].id
    ).toBe("b")
  })
  it("separates remote connections pointing at the same address", async () => {
    backend.remote = 7
    const page = await openPage()
    page.setQueuedPrompts(5, [queuedMessage("a")])
    page.close()
    backend.remote = 8
    const next = await openPage()
    await adopt(next)
    expect(ids(next)).toEqual([])
  })
})

describe("message-level queue handover", () => {
  const old = "codeg:message-queue:v1:conv:5"
  const image = (id: string, length = 585_000) =>
    queuedMessage(id, [{ ...PICTURE, data: id.repeat(length) }])

  it.each(["legacy", "page"])(
    "keeps both full images on %s overflow and removes only the dismissed row",
    async (kind) => {
      const from = [queuedMessage("a"), image("b")]
      if (kind === "legacy") {
        localStorage.setItem(old, JSON.stringify(from))
      } else {
        const first = await openPage()
        first.setQueuedPrompts(5, from)
        first.close()
      }
      const second = await openPage()
      second.setQueuedPrompts(5, [image("c")])
      await adopt(second)
      expect(ids(second)).toEqual(["a", "b"])
      second.removeUnsentPrompt(5, "a")
      second.close()

      const next = await openPage()
      await adopt(next)
      expect(ids(next).sort()).toEqual(["b", "c"])
      for (const row of listed(next)) {
        expect(row.attachmentsLost).toBeUndefined()
        expect(row.draft.blocks).toEqual(image(row.opId).draft.blocks)
      }
      expect(
        next.selectQueued(next.useUnsentPromptsStore.getState(), 5)
      ).toEqual([])
      next.removeUnsentPrompt(5, "b")
      next.removeUnsentPrompt(5, "c")
      next.close()
      const last = await openPage()
      await adopt(last)
      expect(ids(last)).toEqual([])
      expect(localStorage.getItem(old)).toBeNull()
      expect(
        Object.keys(localStorage).filter((key) => key.startsWith("codeg:queue"))
      ).toEqual([])
    }
  )

  it("does not resurrect deleted text or a cleared legacy image after a reduced save", async () => {
    localStorage.setItem(
      old,
      JSON.stringify([queuedMessage("a"), image("b", 1_020_000)])
    )
    const page = await openPage()
    await adopt(page)
    page.removeUnsentPrompt(5, "a")
    page.close()
    const reopened = await openPage()
    await adopt(reopened)
    expect(ids(reopened)).toEqual(["b"])
    expect(listed(reopened)[0].draft.blocks).toEqual(
      image("b", 1_020_000).draft.blocks
    )
    reopened.removeUnsentPrompt(5, "b")
    reopened.close()
    const last = await openPage()
    await adopt(last)
    expect(ids(last)).toEqual([])
  })

  it("drops a single previous-window row while every setItem fails", async () => {
    const first = await openPage()
    first.setQueuedPrompts(5, [queuedMessage("a"), queuedMessage("b")])
    first.close()
    const second = await openPage()
    limitStorage(0)
    await adopt(second)
    second.removeUnsentPrompt(5, "a")
    second.close()
    vi.restoreAllMocks()
    const next = await openPage()
    await adopt(next)
    expect(ids(next)).toEqual(["b"])
  })

  it("retains a draft when the conversation write fails and finds it by conversation after a crash", async () => {
    const page = await openPage()
    page.setQueuedPrompts("draft:new-1", [queuedMessage("a")])
    const write = Storage.prototype.setItem
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
      this: Storage,
      key: string,
      value: string
    ) {
      if (key.startsWith("codeg:queue:local:5:"))
        throw new DOMException("full", "QuotaExceededError")
      write.call(this, key, value)
    })
    page.moveWaitingPrompts("draft:new-1", 5)
    expect(storedKeys()).toHaveLength(1)
    page.close()
    vi.restoreAllMocks()
    const next = await openPage()
    await adopt(next)
    expect(ids(next)).toEqual(["a"])
    await next.adoptLeftPrompts("draft:new-1")
    expect(listed(next, "draft:new-1")).toEqual([])
    next.removeUnsentPrompt(5, "a")
    expect(storedKeys()).toEqual([])
  })

  it("keeps a source during a failed draft transfer when even the forwarding record cannot be written", async () => {
    const page = await openPage()
    page.setQueuedPrompts("draft:new-1", [queuedMessage("a")])
    limitStorage(0)
    page.moveWaitingPrompts("draft:new-1", 5)
    page.close()
    vi.restoreAllMocks()
    const next = await openPage()
    await next.adoptLeftPrompts("draft:new-1")
    expect(listed(next, "draft:new-1").map((p) => p.opId)).toEqual(["a"])
  })

  it("does not consume an old backend's unadopted source on a save before re-entry", async () => {
    const first = await openPage()
    first.setQueuedPrompts(5, [queuedMessage("a")])
    first.close()
    const second = await openPage()
    limitStorage(0)
    await adopt(second)
    vi.restoreAllMocks()
    backend.remote = 8
    second.resetUnsentPrompts()
    second.forgetPrompts(5)
    backend.remote = null
    second.resetUnsentPrompts()
    second.setQueuedPrompts(5, [queuedMessage("new")])
    await adopt(second)
    expect(ids(second)).toEqual(["a"])
    expect(
      second
        .selectQueued(second.useUnsentPromptsStore.getState(), 5)
        .map((row) => row.id)
    ).toEqual(["new"])
  })

  it("does not rewrite a kept picture for unrelated queue changes", async () => {
    const page = await openPage()
    const picture = image("b")
    page.setQueuedPrompts(5, [picture])
    const writes = vi.spyOn(Storage.prototype, "setItem")
    page.setQueuedPrompts(5, [picture, queuedMessage("a")])
    page.setQueuedPrompts(5, [picture])
    expect(
      writes.mock.calls.filter(([, value]) => value.length > 500_000)
    ).toHaveLength(0)
  })
  it("preserves reordered rows after a reload, without rewriting their pictures", async () => {
    const page = await openPage()
    const cards = [image("b", 230_000), image("c", 230_000), queuedMessage("a")]
    page.setQueuedPrompts(5, cards)
    const writes = vi.spyOn(Storage.prototype, "setItem")
    page.setQueuedPrompts(5, [cards[2], cards[1], cards[0]])
    expect(
      writes.mock.calls.filter(([, value]) => value.length > 200_000)
    ).toHaveLength(0)
    page.close()
    const next = await openPage()
    await adopt(next)
    expect(ids(next)).toEqual(["a", "c", "b"])
    next.close()
    const again = await openPage()
    await adopt(again)
    expect(ids(again)).toEqual(["a", "c", "b"])
  })

  it("recovers only the complete copy regardless of which page left a reduced one", async () => {
    const row = {
      opId: "a",
      draft: image("a").draft,
      modeId: null,
      delivery: "not_sent",
      reason: null,
    }
    localStorage.setItem(
      "codeg:queue:local:5:first",
      JSON.stringify({
        savedAt: Date.now(),
        rows: [
          { ...row, attachmentsLost: true, draft: queuedMessage("a").draft },
        ],
      })
    )
    localStorage.setItem(
      "codeg:queue:local:5:second",
      JSON.stringify({ savedAt: Date.now(), rows: [row] })
    )
    const page = await openPage()
    await adopt(page)
    expect(ids(page)).toEqual(["a"])
    expect(listed(page)[0].attachmentsLost).toBeUndefined()
    expect(listed(page)[0].draft.blocks).toEqual(row.draft.blocks)
    page.close()
    const next = await openPage()
    await adopt(next)
    expect(ids(next)).toEqual(["a"])
    expect(listed(next)[0].draft.blocks).toEqual(row.draft.blocks)
  })

  it("does not drop a newer draft copy while transferring or clearing the previous revision", async () => {
    const page = await openPage()
    const draft = "draft:new-1"
    page.setQueuedPrompts(draft, [queuedMessage("a"), queuedMessage("b")])
    const [key] = storedKeys()
    limitStorage(0)
    page.moveWaitingPrompts(draft, 5)
    vi.restoreAllMocks()
    const replacement = JSON.stringify({
      savedAt: Date.now(),
      rows: [
        {
          opId: "replacement",
          draft: queuedMessage("new").draft,
          modeId: null,
          delivery: "not_sent",
          reason: null,
        },
      ],
    })
    localStorage.setItem(key, replacement)
    page.setQueuedPrompts(5, [])
    page.forgetPrompts(5)
    expect(localStorage.getItem(key)).toBe(replacement)
  })

  it("retains a failed handover's full image through another draft handover", async () => {
    const draft = "draft:new-1"
    const first = await openPage()
    first.setQueuedPrompts(draft, [image("b")])
    first.close()
    const page = await openPage()
    limitStorage(2000)
    await page.adoptLeftPrompts(draft)
    page.moveWaitingPrompts(draft, 5)
    page.close()
    vi.restoreAllMocks()
    const next = await openPage()
    await adopt(next)
    expect(ids(next)).toEqual(["b"])
    expect(listed(next)[0].draft.blocks).toEqual(image("b").draft.blocks)
  })

  it("does not adopt a stale page after a backend switch during a wait", async () => {
    const first = await openPage()
    first.setQueuedPrompts(5, [queuedMessage("a")])
    const next = await openPage()
    const pending = next.adoptLeftPrompts(5)
    next.resetUnsentPrompts()
    backend.remote = 9
    first.close()
    await pending
    expect(ids(next)).toEqual([])
    backend.remote = null
    next.resetUnsentPrompts()
    await adopt(next)
    expect(ids(next)).toEqual(["a"])
  })
  it("does not follow a stale draft pointer when a newer copy arrived during the page lock", async () => {
    const first = await openPage()
    first.setQueuedPrompts("draft:new-1", [image("a")])
    const [key] = storedKeys()
    limitStorage(2000)
    first.moveWaitingPrompts("draft:new-1", 5)
    vi.restoreAllMocks()
    const second = await openPage()
    const taking = second.adoptLeftPrompts(5)
    const replacement = JSON.stringify({
      savedAt: Date.now(),
      rows: [
        {
          opId: "new",
          draft: queuedMessage("new").draft,
          modeId: null,
          delivery: "not_sent",
          reason: null,
        },
      ],
    })
    localStorage.setItem(key, replacement)
    first.close()
    await taking
    expect(ids(second)).toEqual([])
    expect(localStorage.getItem(key)).toBe(replacement)
  })

  it("uses a complete prior-window row while a mapped move is waiting, then clears it after delivery", async () => {
    const page = await openPage()
    page.setQueuedPrompts("draft:new-1", [image("a")])
    limitStorage(2000)
    page.moveWaitingPrompts("draft:new-1", 5)
    page.setQueueAside(5)
    vi.restoreAllMocks()
    const live = await openPage()
    await adopt(live)
    expect(ids(live)).toEqual([])
    page.removeUnsentPrompt(5, "a")
    page.close()
    await adopt(live)
    expect(ids(live)).toEqual([])
    expect(storedKeys()).toEqual([])
    expect(
      Object.keys(localStorage).filter((k) => k.startsWith("codeg:queue-move:"))
    ).toEqual([])
  })

  it("never discards the original when a target setItem reports success without saving the value", async () => {
    const first = await openPage()
    first.setQueuedPrompts(5, [queuedMessage("a")])
    first.close()
    const next = await openPage()
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {})
    await adopt(next)
    next.close()
    vi.restoreAllMocks()
    const last = await openPage()
    await adopt(last)
    expect(ids(last)).toEqual(["a"])
  })

  it.each([0, 2000])(
    "retains the first in-flight image with a %i character write limit",
    async (limit) => {
      const page = await openPage()
      const { transferWaitingPromptStorage } =
        await import("@/lib/waiting-prompts")
      const owner = "draft:new-1"
      const prompt = {
        opId: "a",
        draft: image("a").draft,
        modeId: null,
        starting: true,
        afterTurn: null,
      }
      page.noteSentPrompt(owner, prompt)
      limitStorage(limit)
      transferWaitingPromptStorage(owner, 5, new Set(["a"]))
      page.noteSentPrompt(5, prompt)
      page.settleSentPrompt(owner, "a")
      page.addUnsentPrompt(5, {
        opId: prompt.opId,
        draft: prompt.draft,
        modeId: null,
        delivery: "not_sent",
        reason: "offline",
      })
      page.close()
      vi.restoreAllMocks()
      const next = await openPage()
      await adopt(next)
      await next.adoptLeftPrompts(owner)
      // A small forwarding record survives a full-size write failure.
      // When even that is refused, the original draft must remain intact.
      const recovered = limit === 0 ? owner : 5
      expect(listed(next, recovered)).toMatchObject([
        { opId: "a", draft: prompt.draft, delivery: "not_sent" },
      ])
      expect(listed(next, recovered === owner ? 5 : owner)).toEqual([])
      next.removeUnsentPrompt(recovered, "a")
      expect(storedKeys()).toEqual([])
    }
  )

  it("keeps an unplaced sibling when one of the previous window's sends is settled", async () => {
    const first = await openPage()
    first.setQueuedPrompts(5, [queuedMessage("a"), queuedMessage("b")])
    first.close()
    limitStorage(0)
    const second = await openPage()
    await adopt(second)
    second.noteSentPrompt(5, {
      opId: "a",
      draft: queuedMessage("a").draft,
      modeId: null,
      afterTurn: null,
      sentAt: Date.now(),
    })
    second.removeUnsentPrompt(5, "a")
    second.settleSentPrompt(5, "a")
    second.close()
    vi.restoreAllMocks()
    const third = await openPage()
    await adopt(third)
    expect(ids(third)).toEqual(["b"])
  })
})
