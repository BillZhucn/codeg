"use client"

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
  type ReactNode,
} from "react"

import { useOptionalWorkspaceActions } from "@/contexts/workspace-context"
import {
  backDismissLayerOpen,
  entryBackDismissDepth,
  leftoverBackDismissEntries,
  subscribeBackDismissChanges,
  wasPopStateConsumedByBackDismiss,
} from "@/hooks/use-history-back-dismiss"
import { blurActiveElement } from "@/lib/blur-focused-element"
import { isConversationDeleted } from "@/stores/app-workspace-store"

import { effectiveTabOf, ownerTabOf, useMobileLayout } from "./mobile-layout"
import {
  explicitEntrySearch,
  levelAboveOf,
  mobileHref,
  parseMobileLocation,
  sameMobileLocation,
  type MobileLocation,
  type MobileTab,
  type MobileView,
} from "./mobile-location"

/**
 * The phone UI's stack, kept in the browser's own history so the Android back
 * key, the iOS edge swipe and the browser's back all walk it (plan §1.2).
 * Each entry this pushes carries its depth — how many screens above the first
 * entry it is — which is what tells "back" whether there is a screen of ours
 * to go back to: an address opened cold (a reload, a link) has depth 0, and
 * going back from it would leave the app, so "back" goes to the level above
 * (a Settings page's drill-down) or the tab root in place instead.
 */

const DEPTH_KEY = "codegMobileDepth"
const BACK_DISMISS_DEPTH_KEY = "codegBackDismissDepth"
const NEXT_INTERNAL_KEYS = [
  "__NA",
  "_N",
  "__PRIVATE_NEXTJS_INTERNALS_TREE",
] as const
/** Fired after this module moves the address itself: `pushState` and
 *  `replaceState` fire no event of their own. */
const NAV_EVENT = "codeg:mobile-nav"
/** The iOS app's swipe back where the browser's own does not fit: over a
 *  layer (a drawer) or what a closed one left in the history, and on a screen
 *  with no entry of ours below. Sent by the app (`SwipeBack.swift`), which
 *  goes back itself when the page does not take it. */
const NATIVE_BACK_EVENT = "codeg:native-back"

/** Runs synchronously on `popstate` before `useSyncExternalStore` reads
 *  `window.location.search`, so an unwound base entry has its replaced URL
 *  before any subscriber renders. */
const prePopStateHandlers = new Set<(event: PopStateEvent) => void>()
let lastSilentUnwindPopState: Event | null = null

function currentDepth(): number {
  const state: unknown = window.history.state
  if (state && typeof state === "object" && DEPTH_KEY in state) {
    const value = (state as Record<string, unknown>)[DEPTH_KEY]
    if (typeof value === "number" && Number.isInteger(value) && value > 0) {
      return value
    }
  }
  return 0
}

function subscribe(onChange: () => void): () => void {
  const onPopState = (event: PopStateEvent) => {
    for (const handler of prePopStateHandlers) handler(event)
    // Release any focused input before React hides the kept-alive screen:
    // hiding a focused field via `display: none` / `visibility: hidden`
    // orphans iOS WKWebView's native `^ v ✓` form accessory bar. Skip only
    // for a background base-entry unwind that stays on the same screen.
    if (lastSilentUnwindPopState !== event) {
      blurActiveElement()
    }
    onChange()
  }
  window.addEventListener("popstate", onPopState)
  window.addEventListener(NAV_EVENT, onChange)
  return () => {
    window.removeEventListener("popstate", onPopState)
    window.removeEventListener(NAV_EVENT, onChange)
  }
}

const readSearch = () => window.location.search
const serverSearch = () => ""

function currentLocation(): MobileLocation {
  return parseMobileLocation(window.location.search)
}

/**
 * Call `window.history.replaceState` without tripping Next.js App Router's
 * internal `__NA` / `_N` loop guard (`app-router.js` skips updating its
 * `canonicalUrl` when `data.__NA || data._N` is truthy, and copies its own
 * internal keys back onto `data` when they are omitted). If a non-Next
 * wrapper is installed that does not re-attach Next's markers, put them back
 * via `History.prototype.replaceState` so `handlePopState` never reloads.
 */
function replaceHistoryState(
  state: Record<string, unknown>,
  href: string
): void {
  const hasNextMarker = "__NA" in state || "_N" in state
  if (
    !hasNextMarker ||
    window.history.replaceState === History.prototype.replaceState
  ) {
    window.history.replaceState(state, "", href)
    return
  }
  const savedNext: Record<string, unknown> = {}
  const clean: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(state)) {
    if ((NEXT_INTERNAL_KEYS as readonly string[]).includes(key)) {
      savedNext[key] = value
    } else {
      clean[key] = value
    }
  }
  window.history.replaceState(clean, "", href)
  const after: unknown = window.history.state
  const restoredByNext =
    after && typeof after === "object" && ("__NA" in after || "_N" in after)
  if (!restoredByNext) {
    History.prototype.replaceState.call(
      window.history,
      { ...clean, ...savedNext },
      "",
      href
    )
  }
}

function replaceEntry(
  location: MobileLocation,
  mobileDepth: number,
  keepDismissDepth: boolean
): void {
  if (!sameMobileLocation(location, currentLocation())) {
    blurActiveElement()
  }
  const prev: unknown = window.history.state
  const nextState: Record<string, unknown> =
    prev && typeof prev === "object"
      ? { ...(prev as Record<string, unknown>) }
      : {}
  if (!keepDismissDepth) {
    delete nextState[BACK_DISMISS_DEPTH_KEY]
  }
  nextState[DEPTH_KEY] = mobileDepth
  replaceHistoryState(nextState, mobileHref(location))
}

function pushEntry(location: MobileLocation): void {
  if (!sameMobileLocation(location, currentLocation())) {
    blurActiveElement()
  }
  // A fresh state, not the current one spread: a layer's back-dismiss
  // entry (`useHistoryBackDismiss`) must not be carried onto a screen.
  window.history.pushState(
    { [DEPTH_KEY]: currentDepth() + 1 },
    "",
    mobileHref(location)
  )
  window.dispatchEvent(new Event(NAV_EVENT))
}

export interface MobileNavigator {
  location: MobileLocation
  /** Push `view` above the current tab root's stack. */
  push: (view: MobileView) => void
  /** Swap the top screen for `view` (`null`: the tab root). */
  replace: (view: MobileView | null) => void
  /** One screen back — when there is no entry of ours, to the level above
   *  in a Settings page's drill-down, else to the tab root (or the search the
   *  screen was opened from, and from the search to the list). */
  back: () => void
  /** Put the search in the place of the conversations' list; side by side,
   *  the screen beside it stays. */
  openSearch: () => void
  /** Put the list back in its place, the screen beside it left as it is. */
  closeSearch: () => void
  /** Show a tab's root — side by side, with what it showed last beside it.
   *  Tabs do not stack: a switch replaces the entry. */
  switchTab: (tab: MobileTab) => void
}

/** What a tab shows beside its list again when it is switched back to: a
 *  conversation, an assistant, a page, a Settings page (with its drill-down
 *  — the page checks it, and falls back to its list). Not a draft or the
 *  task settings, whose addresses may no longer hold (a draft since sent,
 *  say) — the browser's history still has them. */
function restorable(view: MobileView): boolean {
  return (
    view.v === "conv" ||
    view.v === "bot" ||
    view.v === "page" ||
    view.v === "settings"
  )
}

/** The navigator's moves, without the place. */
export type MobileNavActions = Omit<MobileNavigator, "location">

const MobileNavigatorContext = createContext<MobileNavigator | null>(null)
const MobileNavActionsContext = createContext<MobileNavActions | null>(null)

export function MobileNavigatorProvider({ children }: { children: ReactNode }) {
  const search = useSyncExternalStore(subscribe, readSearch, serverSearch)
  const location = useMemo(() => parseMobileLocation(search), [search])

  // On arrival, the place the address means written into it — in a layout
  // effect, so before any bridge's passive effect takes its entry parameter
  // (`pa`, `harness`) off the address. The entry's history state is kept.
  useLayoutEffect(() => {
    const next = explicitEntrySearch(window.location.search)
    if (next === null) return
    const { pathname, hash } = window.location
    const prev: unknown = window.history.state
    const href = `${pathname}${next}${hash}`
    if (prev && typeof prev === "object") {
      replaceHistoryState({ ...(prev as Record<string, unknown>) }, href)
    } else {
      window.history.replaceState(prev, "", href)
    }
    window.dispatchEvent(new Event(NAV_EVENT))
  }, [])

  const layout = useMobileLayout()
  // Side by side: what each tab showed last.
  const lastViews = useRef(new Map<MobileTab, MobileView>())
  useEffect(() => {
    const view = location.view
    if (view !== null && restorable(view))
      lastViews.current.set(ownerTabOf(view), view)
  }, [location])

  const activateConversationPane =
    useOptionalWorkspaceActions()?.activateConversationPane

  // When `replace` (e.g. a draft binding into `v=conv&id=N`) runs while one or
  // more `useHistoryBackDismiss` entries sit above the screen's own base
  // entry, rewriting only the top entry leaves the base entry below with the
  // old `v=new` URL — which iOS native swipe (`SwipeBack.swift`), Android
  // `webView.goBack()` and browser `history.back()` would land on. We rewrite
  // the top entry synchronously and unwind onto the base entry on the next
  // turn (or once an open overlay closes), rewriting the base entry inside
  // `prePopStateHandlers` before subscribers read `window.location.search`.
  type UnwindFollowUp =
    | { kind: "push"; view: MobileView }
    | { kind: "search"; location: MobileLocation }
    | { kind: "replace"; location: MobileLocation }
    | { kind: "back" }

  const pendingBaseReplacesRef = useRef(new Map<number, MobileLocation>())
  const unwindTimerRef = useRef<number | null>(null)
  const unwindingRef = useRef<{
    location: MobileLocation
    mobileDepth: number
    followUps: UnwindFollowUp[]
  } | null>(null)
  const queuedFollowUpsRef = useRef<UnwindFollowUp[]>([])
  const programmaticBackCountRef = useRef(0)

  const hasInFlightTraversal = useCallback(
    () => unwindingRef.current !== null || programmaticBackCountRef.current > 0,
    []
  )

  const activeFollowUpQueue = useCallback(
    (): UnwindFollowUp[] =>
      unwindingRef.current !== null
        ? unwindingRef.current.followUps
        : queuedFollowUpsRef.current,
    []
  )

  const effectiveCurrentLocation = useCallback((): MobileLocation => {
    const unwinding = unwindingRef.current
    const queue =
      unwinding !== null ? unwinding.followUps : queuedFollowUpsRef.current
    let loc = unwinding !== null ? unwinding.location : currentLocation()
    if (queue.length === 0) return loc
    const stack: MobileLocation[] = [loc]
    for (const step of queue) {
      if (step.kind === "push") {
        loc = { ...loc, view: step.view }
        stack.push(loc)
      } else if (step.kind === "search") {
        loc = step.location
        stack.push(loc)
      } else if (step.kind === "replace") {
        loc = step.location
        stack[stack.length - 1] = loc
      } else if (stack.length > 1) {
        stack.pop()
        loc = stack[stack.length - 1]!
      } else {
        loc = { ...loc, view: null }
        stack[0] = loc
      }
    }
    return loc
  }, [])

  const cancelUnwindTimer = useCallback(() => {
    if (unwindTimerRef.current !== null) {
      window.clearTimeout(unwindTimerRef.current)
      unwindTimerRef.current = null
    }
  }, [])

  const scheduleUnwind = useCallback(() => {
    cancelUnwindTimer()
    unwindTimerRef.current = window.setTimeout(() => {
      unwindTimerRef.current = null
      if (hasInFlightTraversal() || backDismissLayerOpen()) return
      const depth = currentDepth()
      const targetLocation = pendingBaseReplacesRef.current.get(depth)
      if (!targetLocation) return
      const leftover = leftoverBackDismissEntries()
      if (leftover <= 0) {
        if (entryBackDismissDepth() === 0) {
          replaceEntry(targetLocation, depth, false)
          pendingBaseReplacesRef.current.delete(depth)
        }
        return
      }
      unwindingRef.current = {
        location: targetLocation,
        mobileDepth: depth,
        followUps: [],
      }
      window.history.go(-leftover)
    }, 0)
  }, [cancelUnwindTimer, hasInFlightTraversal])

  const replaceImmediate = useCallback(
    (next: MobileLocation) => {
      const mobileDepth = currentDepth()
      const dismissDepth = entryBackDismissDepth()
      replaceEntry(next, mobileDepth, dismissDepth > 0)
      window.dispatchEvent(new Event(NAV_EVENT))
      if (dismissDepth === 0) {
        cancelUnwindTimer()
        pendingBaseReplacesRef.current.delete(mobileDepth)
        return
      }
      pendingBaseReplacesRef.current.set(mobileDepth, next)
      if (!backDismissLayerOpen()) {
        scheduleUnwind()
      }
    },
    [cancelUnwindTimer, scheduleUnwind]
  )

  const replaceLocation = useCallback(
    (next: MobileLocation) => {
      const unwinding = unwindingRef.current
      if (unwinding !== null) {
        if (
          unwinding.followUps.length === 0 &&
          queuedFollowUpsRef.current.length === 0
        ) {
          unwinding.location = next
          pendingBaseReplacesRef.current.set(unwinding.mobileDepth, next)
          replaceEntry(next, currentDepth(), true)
          window.dispatchEvent(new Event(NAV_EVENT))
        } else {
          unwinding.followUps.push({ kind: "replace", location: next })
        }
        return
      }
      if (programmaticBackCountRef.current > 0) {
        queuedFollowUpsRef.current.push({ kind: "replace", location: next })
        return
      }
      replaceImmediate(next)
    },
    [replaceImmediate]
  )

  const push = useCallback(
    (view: MobileView) => {
      const now = effectiveCurrentLocation()
      const next = { ...now, view }
      // The row of what is shown, tapped again: no entry that shows the same,
      // but a file viewer covering that screen gives way to what was tapped.
      if (sameMobileLocation(next, now)) {
        activateConversationPane?.()
        return
      }
      // A draft is a singleton screen: asking for "new conversation" while
      // already on a draft (e.g. after switching folders in the composer)
      // updates it in place rather than stacking a second `v=new` entry.
      if (now.view?.v === "new" && view.v === "new") {
        replaceLocation(next)
        return
      }
      // Once `history.go(...)` has been issued, `pushState` will not cancel
      // the browser's queued traversal in WebKit/Chromium: queue the push so
      // it runs as soon as the in-flight `popstate` lands.
      if (hasInFlightTraversal()) {
        activeFollowUpQueue().push({ kind: "push", view })
        return
      }
      cancelUnwindTimer()
      pushEntry(next)
    },
    [
      activateConversationPane,
      activeFollowUpQueue,
      cancelUnwindTimer,
      effectiveCurrentLocation,
      hasInFlightTraversal,
      replaceLocation,
    ]
  )

  const replace = useCallback(
    (view: MobileView | null) => {
      replaceLocation({ ...effectiveCurrentLocation(), view })
    },
    [effectiveCurrentLocation, replaceLocation]
  )

  const backImmediate = useCallback(() => {
    blurActiveElement()
    cancelUnwindTimer()
    const now = currentLocation()
    if (
      layout !== "compact" &&
      now.search &&
      now.view?.v === "conv" &&
      isConversationDeleted(now.view.id)
    ) {
      // Back to the results without revealing the deleted conversation.
      replaceImmediate({ ...now, view: null })
      return
    }
    const depth = currentDepth()
    pendingBaseReplacesRef.current.delete(depth)
    if (depth > 0) {
      // Over the entries closed layers left (a drawer closed with its ✕, not
      // with a back): a back onto one shows nothing, so this one tap would
      // take two.
      programmaticBackCountRef.current += 1
      window.history.go(-(1 + leftoverBackDismissEntries()))
      return
    }
    const leftover = leftoverBackDismissEntries()
    const rootLocation: MobileLocation = {
      tab: now.tab,
      view: layout === "wide" ? null : levelAboveOf(now.view),
      search: now.search && now.view !== null,
    }
    if (leftover === 0) {
      replaceImmediate(rootLocation)
      return
    }
    // The screen's own entry, below what closed layers left on it: unwind to
    // it and rewrite it before subscribers read the address.
    unwindingRef.current = {
      location: rootLocation,
      mobileDepth: 0,
      followUps: [],
    }
    window.history.go(-leftover)
  }, [cancelUnwindTimer, layout, replaceImmediate])

  const back = useCallback(() => {
    blurActiveElement()
    cancelUnwindTimer()
    if (hasInFlightTraversal()) {
      const queue = activeFollowUpQueue()
      const last = queue[queue.length - 1]
      if (last?.kind === "push" || last?.kind === "search") {
        queue.pop()
      } else {
        queue.push({ kind: "back" })
      }
      return
    }
    backImmediate()
  }, [
    activeFollowUpQueue,
    backImmediate,
    cancelUnwindTimer,
    hasInFlightTraversal,
  ])

  const drainFollowUps = useCallback(() => {
    while (queuedFollowUpsRef.current.length > 0) {
      if (
        unwindingRef.current !== null ||
        programmaticBackCountRef.current > 0
      ) {
        return
      }
      const step = queuedFollowUpsRef.current.shift()!
      if (step.kind === "search") {
        pushEntry(step.location)
      } else if (step.kind === "push") {
        const now = currentLocation()
        const next = { ...now, view: step.view }
        if (sameMobileLocation(next, now)) {
          activateConversationPane?.()
          continue
        }
        if (now.view?.v === "new" && step.view.v === "new") {
          replaceImmediate(next)
        } else {
          pushEntry(next)
        }
      } else if (step.kind === "replace") {
        replaceImmediate(step.location)
      } else {
        backImmediate()
      }
    }
  }, [activateConversationPane, backImmediate, replaceImmediate])

  useLayoutEffect(() => {
    const readSnapshot = () => {
      const location = currentLocation()
      return {
        href: mobileHref(location),
        searching: location.search === true,
        mobileDepth: currentDepth(),
        dismissDepth: entryBackDismissDepth(),
      }
    }
    let snapshot = readSnapshot()
    let lastHandledPopState: Event | null = null

    const syncSnapshot = () => {
      snapshot = readSnapshot()
    }

    const flushQueuedStepsFromPopState = () => {
      while (queuedFollowUpsRef.current.length > 0) {
        const nextStep = queuedFollowUpsRef.current[0]!
        if (nextStep.kind === "back") {
          queueMicrotask(drainFollowUps)
          return true
        }
        queuedFollowUpsRef.current.shift()
        if (nextStep.kind === "search") {
          pushEntry(nextStep.location)
        } else if (nextStep.kind === "push") {
          const now = currentLocation()
          const next = { ...now, view: nextStep.view }
          if (sameMobileLocation(next, now)) {
            activateConversationPane?.()
          } else if (now.view?.v === "new" && nextStep.view.v === "new") {
            replaceImmediate(next)
          } else {
            pushEntry(next)
          }
        } else {
          replaceImmediate(nextStep.location)
        }
        if (
          unwindingRef.current !== null ||
          programmaticBackCountRef.current > 0
        ) {
          return true
        }
      }
      return false
    }

    const onPrePopState = (event: PopStateEvent) => {
      if (lastHandledPopState === event) return
      lastHandledPopState = event
      const prev = snapshot
      const unwinding = unwindingRef.current
      if (unwinding !== null) {
        unwindingRef.current = null
        pendingBaseReplacesRef.current.delete(unwinding.mobileDepth)
        replaceEntry(unwinding.location, unwinding.mobileDepth, false)
        if (unwinding.followUps.length > 0) {
          queuedFollowUpsRef.current.unshift(...unwinding.followUps)
        }
        const scheduledAsyncStep = flushQueuedStepsFromPopState()
        snapshot = readSnapshot()
        if (!scheduledAsyncStep && snapshot.href === prev.href) {
          lastSilentUnwindPopState = event
        }
        return
      }

      const depth = currentDepth()
      const pending = pendingBaseReplacesRef.current.get(depth)
      if (pending !== undefined && entryBackDismissDepth() === 0) {
        pendingBaseReplacesRef.current.delete(depth)
        replaceEntry(pending, depth, false)
      }

      // A search closed beside a result has no words to return to. Settle
      // its old entry before the subscribers read this pop, after applying
      // any pending draft binding.
      const landed = currentLocation()
      if (landed.search && !prev.searching) {
        replaceEntry(
          { ...landed, search: false },
          depth,
          entryBackDismissDepth() > 0
        )
      }
      const now = readSnapshot()
      snapshot = now

      if (programmaticBackCountRef.current > 0) {
        programmaticBackCountRef.current -= 1
        if (
          programmaticBackCountRef.current === 0 &&
          queuedFollowUpsRef.current.length > 0
        ) {
          flushQueuedStepsFromPopState()
          snapshot = readSnapshot()
          return
        }
        if (
          pendingBaseReplacesRef.current.has(now.mobileDepth) &&
          !backDismissLayerOpen() &&
          leftoverBackDismissEntries() > 0
        ) {
          scheduleUnwind()
        }
        return
      }

      // External history back (Android `webView.goBack()`, browser back) that
      // stepped down onto a dead leftover `useHistoryBackDismiss` entry of the
      // same screen: wait for all synchronous `popstate` listeners so an open
      // overlay can mark `event` consumed first; if nothing consumed it, keep
      // stepping back so one gesture closes the layer or leaves the screen.
      if (
        now.dismissDepth < prev.dismissDepth &&
        now.mobileDepth === prev.mobileDepth &&
        now.href === prev.href
      ) {
        queueMicrotask(() => {
          if (wasPopStateConsumedByBackDismiss(event)) return
          if (backDismissLayerOpen()) {
            programmaticBackCountRef.current += 1
            window.history.back()
            return
          }
          const { view, search } = currentLocation()
          if (view !== null || search) {
            back()
          }
        })
        return
      }

      if (
        pendingBaseReplacesRef.current.has(now.mobileDepth) &&
        !backDismissLayerOpen() &&
        leftoverBackDismissEntries() > 0
      ) {
        scheduleUnwind()
      }
    }

    const onBackDismissChange = () => {
      syncSnapshot()
      if (
        pendingBaseReplacesRef.current.has(currentDepth()) &&
        !backDismissLayerOpen() &&
        leftoverBackDismissEntries() > 0
      ) {
        scheduleUnwind()
      }
    }

    prePopStateHandlers.add(onPrePopState)
    window.addEventListener("popstate", onPrePopState)
    window.addEventListener(NAV_EVENT, syncSnapshot)
    const offDismiss = subscribeBackDismissChanges(onBackDismissChange)
    return () => {
      cancelUnwindTimer()
      prePopStateHandlers.delete(onPrePopState)
      window.removeEventListener("popstate", onPrePopState)
      window.removeEventListener(NAV_EVENT, syncSnapshot)
      offDismiss()
    }
  }, [
    activateConversationPane,
    back,
    cancelUnwindTimer,
    drainFollowUps,
    replaceImmediate,
    scheduleUnwind,
  ])

  useEffect(() => {
    const onNativeBack = (event: Event) => {
      event.preventDefault()
      blurActiveElement()
      const { view, search } = effectiveCurrentLocation()
      if (backDismissLayerOpen()) window.history.back()
      else if (view !== null || search) back()
    }
    window.addEventListener(NATIVE_BACK_EVENT, onNativeBack)
    return () => window.removeEventListener(NATIVE_BACK_EVENT, onNativeBack)
  }, [back, effectiveCurrentLocation])
  const searchedFrom = useRef<MobileLocation | null>(null)
  const openSearch = useCallback(() => {
    const now = effectiveCurrentLocation()
    if (now.search) return
    searchedFrom.current = now
    const next: MobileLocation = {
      tab: "conversations",
      view: now.view,
      search: true,
    }
    if (hasInFlightTraversal()) {
      activeFollowUpQueue().push({ kind: "search", location: next })
      return
    }
    cancelUnwindTimer()
    pushEntry(next)
  }, [
    activeFollowUpQueue,
    cancelUnwindTimer,
    effectiveCurrentLocation,
    hasInFlightTraversal,
  ])

  const closeSearch = useCallback(() => {
    const now = effectiveCurrentLocation()
    if (!now.search) return
    const left: MobileLocation = { ...now, search: false }
    const from = searchedFrom.current
    const depth = currentDepth()
    if (
      hasInFlightTraversal() ||
      depth === 0 ||
      (now.view !== null && (!from || !sameMobileLocation(from, left)))
    ) {
      replaceLocation(left)
      return
    }
    // The search entry sits over the list, or the conversation beside it.
    // Reuse the same unwind as a bound draft, so a fast push after close
    // lands on the right screen and a deleted conversation cannot return.
    blurActiveElement()
    cancelUnwindTimer()
    pendingBaseReplacesRef.current.delete(depth)
    unwindingRef.current = {
      location: left,
      mobileDepth: depth - 1,
      followUps: [],
    }
    window.history.go(-(1 + leftoverBackDismissEntries()))
  }, [
    cancelUnwindTimer,
    effectiveCurrentLocation,
    hasInFlightTraversal,
    replaceLocation,
  ])

  const switchTab = useCallback(
    (tab: MobileTab) => {
      const now = effectiveCurrentLocation()
      if (layout === "compact") {
        if (now.tab === tab && now.view === null && !now.search) return
        replaceLocation({ tab, view: null })
        return
      }
      // The tasks asked for (their tab, or a task opened from elsewhere):
      // their page, not the settings over it.
      if (tab === "tasks") {
        if (now.tab === "tasks" && now.view === null) return
        replaceLocation({ tab, view: null })
        return
      }
      // The tab shown already, its list and what is beside it: stays — but
      // the search gives the list its place back.
      if (effectiveTabOf(now, layout) === tab) {
        if (now.search && tab === "conversations") closeSearch()
        return
      }
      const last = lastViews.current.get(tab) ?? null
      const view =
        last?.v === "conv" && isConversationDeleted(last.id) ? null : last
      replaceLocation({ tab, view })
    },
    [closeSearch, effectiveCurrentLocation, layout, replaceLocation]
  )

  const actions = useMemo(
    () => ({ push, replace, back, openSearch, closeSearch, switchTab }),
    [push, replace, back, openSearch, closeSearch, switchTab]
  )
  const value = useMemo(() => ({ location, ...actions }), [location, actions])
  return (
    <MobileNavActionsContext.Provider value={actions}>
      <MobileNavigatorContext.Provider value={value}>
        {children}
      </MobileNavigatorContext.Provider>
    </MobileNavActionsContext.Provider>
  )
}

export function useMobileNavigator(): MobileNavigator {
  const ctx = useContext(MobileNavigatorContext)
  if (!ctx) {
    throw new Error(
      "useMobileNavigator must be used within MobileNavigatorProvider"
    )
  }
  return ctx
}

/**
 * The navigator's moves alone: the same object across navigations (until the
 * layout changes), so a tab root kept mounted behind another tab (see
 * `MobileShell`) does not render again each time the place changes, as it
 * would through `useMobileNavigator`.
 */
export function useMobileNavActions(): MobileNavActions {
  const ctx = useContext(MobileNavActionsContext)
  if (!ctx) {
    throw new Error(
      "useMobileNavActions must be used within MobileNavigatorProvider"
    )
  }
  return ctx
}

/**
 * One thing about the place, read from the address: a component that reads
 * the place only through this renders again when that thing changes, not on
 * every navigation. `select` must return a primitive (or a value that is
 * `Object.is`-equal for the same address) — a fresh object each call would
 * never settle.
 */
export function useMobileLocationSelect<T>(
  select: (location: MobileLocation) => T
): T {
  return useSyncExternalStore(
    subscribe,
    () => select(currentLocation()),
    () => select(parseMobileLocation(serverSearch()))
  )
}
