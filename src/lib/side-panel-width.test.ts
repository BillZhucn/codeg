import { afterEach, beforeEach, describe, expect, it } from "vitest"

import {
  __resetSidePanelWidthStoreForTests,
  clampSidePanelWidth,
  DEFAULT_SIDE_PANEL_WIDTH,
  getSidePanelWidth,
  MAX_SIDE_PANEL_WIDTH,
  MIN_SIDE_PANEL_WIDTH,
  resetSidePanelWidth,
  setSidePanelWidth,
  SIDE_PANEL_WIDTH_STORAGE_KEY,
} from "./side-panel-width"

describe("sidePanelWidth store", () => {
  beforeEach(() => {
    window.localStorage.clear()
    __resetSidePanelWidthStoreForTests()
  })

  afterEach(() => {
    window.localStorage.clear()
    __resetSidePanelWidthStoreForTests()
  })

  it("defaults to 576px (36rem) when nothing is stored", () => {
    expect(getSidePanelWidth()).toBe(DEFAULT_SIDE_PANEL_WIDTH)
  })

  it("clamps to min, max, and viewport margin", () => {
    expect(clampSidePanelWidth(200, 1440)).toBe(MIN_SIDE_PANEL_WIDTH)
    expect(clampSidePanelWidth(2000, 2000)).toBe(MAX_SIDE_PANEL_WIDTH)
    expect(clampSidePanelWidth(900, 700)).toBe(668)
    expect(clampSidePanelWidth(500, 380)).toBe(MIN_SIDE_PANEL_WIDTH)
  })

  it("reads persisted width lazily and ignores invalid stored values", () => {
    window.localStorage.setItem(SIDE_PANEL_WIDTH_STORAGE_KEY, "740")
    expect(getSidePanelWidth()).toBe(740)

    __resetSidePanelWidthStoreForTests()
    window.localStorage.setItem(SIDE_PANEL_WIDTH_STORAGE_KEY, "not-a-number")
    expect(getSidePanelWidth()).toBe(DEFAULT_SIDE_PANEL_WIDTH)
  })

  it("only writes localStorage when persist=true and resets cleanly", () => {
    setSidePanelWidth(720, { persist: false })
    expect(getSidePanelWidth()).toBe(720)
    expect(window.localStorage.getItem(SIDE_PANEL_WIDTH_STORAGE_KEY)).toBeNull()

    setSidePanelWidth(760, { persist: true })
    expect(getSidePanelWidth()).toBe(760)
    expect(window.localStorage.getItem(SIDE_PANEL_WIDTH_STORAGE_KEY)).toBe(
      "760"
    )

    resetSidePanelWidth()
    expect(getSidePanelWidth()).toBe(DEFAULT_SIDE_PANEL_WIDTH)
    expect(window.localStorage.getItem(SIDE_PANEL_WIDTH_STORAGE_KEY)).toBeNull()
  })
})
