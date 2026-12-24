import { beforeEach, describe, expect, it } from "vitest"

import {
  applyConfigValuesToOptions,
  clearConnectSelection,
  clearLastSelectedAgent,
  getSavedLastAgent,
  getSavedModeId,
  getSavedPrefsForConnect,
  getSelectorPrefsVersion,
  saveConfigPreference,
  saveLastSelectedAgent,
  saveModePreference,
  setConnectSelection,
  subscribeSelectorPrefs,
} from "./selector-prefs-storage"
import type { SessionConfigOptionInfo } from "@/lib/types"

const STORAGE_KEY = "codeg:selector-prefs"

function seed(prefs: Record<string, unknown>) {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs))
}

describe("selector-prefs-storage", () => {
  beforeEach(() => localStorage.clear())

  it("persists non-mode config picks and never persists mode", () => {
    saveModePreference("codex", {
      current_mode_id: "plan",
      available_modes: [],
    })
    saveConfigPreference("codex", "mode", "plan")
    saveConfigPreference("codex", "model", "gpt-5.3-codex")
    expect(getSavedModeId("codex")).toBeNull()
    expect(getSavedPrefsForConnect("codex")).toEqual({
      modeId: null,
      configValues: { model: "gpt-5.3-codex" },
    })
  })

  it("ignores legacy persisted modeId and configValues.mode on read", () => {
    seed({
      codex: {
        modeId: "plan",
        configValues: { mode: "plan", model: "gpt-5.3-codex" },
      },
      claude_code: {
        modeId: "default",
        configValues: { mode: "default" },
      },
    })
    expect(getSavedModeId("codex")).toBeNull()
    expect(getSavedPrefsForConnect("codex")).toEqual({
      modeId: null,
      configValues: { model: "gpt-5.3-codex" },
    })
    expect(getSavedPrefsForConnect("claude_code")).toEqual({
      modeId: null,
      configValues: null,
    })

    saveConfigPreference("codex", "effort", "high")
    expect(JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}").codex).toEqual(
      {
        configValues: { model: "gpt-5.3-codex", effort: "high" },
      }
    )
  })

  it("reports nothing for an agent with no saved prefs", () => {
    expect(getSavedPrefsForConnect("grok")).toEqual({
      modeId: null,
      configValues: null,
    })
  })

  it("heals a Cursor model saved as a stringified variant", () => {
    // Pre-parameterized-picker rows hold the whole variant. cursor-agent now
    // rejects anything but the base id, so without this the preference would
    // fail to apply on EVERY connect and the user would silently keep landing
    // on whatever model Cursor picked. The bracketed parameters are not lost —
    // the agent re-offers them as their own selectors.
    seed({
      cursor: {
        configValues: {
          model:
            "claude-opus-5[thinking=true,context=300k,effort=high,fast=false]",
          effort: "max",
        },
      },
    })
    expect(getSavedPrefsForConnect("cursor").configValues).toEqual({
      model: "claude-opus-5",
      effort: "max",
    })
  })

  it("heals a custom agent that wraps the same cursor-agent binary", () => {
    // The capability gate that turns the new picker on keys on the LAUNCH
    // RECIPE (`cursor-agent … acp`), not on the built-in id — so a custom
    // agent gets the new surface and the same stale preference under a
    // user-chosen id. Matching the agent id instead of the value's shape
    // would strand these users on every reconnect, forever.
    seed({
      "my-cursor": {
        configValues: {
          model: "composer-2.5[fast=true]",
        },
      },
    })
    expect(getSavedPrefsForConnect("my-cursor").configValues).toEqual({
      model: "composer-2.5",
    })
  })

  it("leaves an already-bare model untouched", () => {
    seed({
      cursor: { configValues: { model: "claude-opus-5" } },
      codex: { configValues: { model: "gpt-5.3-codex" } },
    })
    expect(getSavedPrefsForConnect("cursor").configValues).toEqual({
      model: "claude-opus-5",
    })
    expect(getSavedPrefsForConnect("codex").configValues).toEqual({
      model: "gpt-5.3-codex",
    })
  })

  it("does not maul a value that only looks bracketed", () => {
    seed({
      cursor: {
        configValues: {
          // No closing bracket.
          model: "claude-opus-5[thinking=true",
          // Not the model key at all — never touched.
          effort: "[max]",
        },
      },
      // A trailing bracket with no `key=value` inside is a plain id, not a
      // stringified variant. Cursor ships none today, but the guard is what
      // lets this run un-scoped across every agent.
      codex: { configValues: { model: "weird[thing]" } },
      grok: { configValues: { model: "[a=b]" } },
      // OpenCode's selector value is `<provider>/<modelId>` built from the
      // user's OWN config, so the model id is arbitrary. `key=value` shape
      // alone would truncate these on every reconnect: the first is caught by
      // requiring cursor's parameter NAMES, the second — which collides with
      // that vocabulary head-on — by the namespaced-id guard, since no cursor
      // id contains a slash.
      opencode: { configValues: { model: "mygw/llama[quant=q4]" } },
      "opencode-2": { configValues: { model: "mygw/llama[fast=true]" } },
    })
    expect(getSavedPrefsForConnect("cursor").configValues).toEqual({
      model: "claude-opus-5[thinking=true",
      effort: "[max]",
    })
    expect(getSavedPrefsForConnect("codex").configValues).toEqual({
      model: "weird[thing]",
    })
    // Nothing but the suffix — healing it would save an empty model.
    expect(getSavedPrefsForConnect("grok").configValues).toEqual({
      model: "[a=b]",
    })
    expect(getSavedPrefsForConnect("opencode").configValues).toEqual({
      model: "mygw/llama[quant=q4]",
    })
    expect(getSavedPrefsForConnect("opencode-2").configValues).toEqual({
      model: "mygw/llama[fast=true]",
    })
  })

  it("heals only when every bracketed key is one of cursor's parameters", () => {
    seed({
      cursor: {
        configValues: { model: "claude-opus-5[thinking=true,quant=q4]" },
      },
      "other-cursor": {
        configValues: { model: "claude-opus-5[thinking=true,effort=max]" },
      },
    })
    // One foreign key is enough to disqualify the whole suffix: a partial
    // match here would mean truncating somebody else's legitimate id.
    expect(getSavedPrefsForConnect("cursor").configValues).toEqual({
      model: "claude-opus-5[thinking=true,quant=q4]",
    })
    expect(getSavedPrefsForConnect("other-cursor").configValues).toEqual({
      model: "claude-opus-5",
    })
  })

  it("starts the built-in Kiro from the retired custom agent's non-mode picks", () => {
    // The migration that turned `custom:kiro-cli` into `kiro` never sees this
    // device-local store, so a user's chosen non-mode options carry over while
    // legacy mode picks are ignored.
    seed({
      "custom:kiro-cli": {
        modeId: "reviewer",
        configValues: { mode: "reviewer", effort: "high" },
      },
    })
    expect(getSavedModeId("kiro")).toBeNull()
    expect(getSavedPrefsForConnect("kiro")).toEqual({
      modeId: null,
      configValues: { effort: "high" },
    })

    // The built-in's first pick keeps the inherited non-mode value beside it…
    saveConfigPreference("kiro", "model", "claude-sonnet-5")
    expect(getSavedPrefsForConnect("kiro")).toEqual({
      modeId: null,
      configValues: { effort: "high", model: "claude-sonnet-5" },
    })
    // …and mode picks are never persisted.
    saveModePreference("kiro", {
      current_mode_id: "kiro_planner",
      available_modes: [],
    })
    expect(getSavedModeId("kiro")).toBeNull()
    // The custom agent's entry is never rewritten.
    expect(
      JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}")["custom:kiro-cli"]
    ).toEqual({
      modeId: "reviewer",
      configValues: { mode: "reviewer", effort: "high" },
    })
  })

  it("prefers the built-in Kiro's own picks over the retired agent's", () => {
    seed({
      "custom:kiro-cli": { modeId: "reviewer" },
      kiro: { configValues: { model: "claude-sonnet-5" } },
    })
    expect(getSavedPrefsForConnect("kiro")).toEqual({
      modeId: null,
      configValues: { model: "claude-sonnet-5" },
    })
  })

  describe("one-off connect selections", () => {
    beforeEach(() => clearConnectSelection("ask-1"))

    it("lays a surface's own selection (including one-off mode) over the saved default", () => {
      seed({
        codex: {
          modeId: "default",
          configValues: { mode: "default", model: "gpt-5.3-codex" },
        },
      })
      saveConfigPreference("codex", "effort", "high")
      setConnectSelection("ask-1", "codex", { mode: "plan", model: "gpt-6.2" })

      expect(getSavedPrefsForConnect("codex", "ask-1")).toEqual({
        modeId: null,
        configValues: { mode: "plan", model: "gpt-6.2", effort: "high" },
      })
      // Other surfaces still start from the default, which has no mode.
      expect(getSavedPrefsForConnect("codex", "tab-2").configValues).toEqual({
        model: "gpt-5.3-codex",
        effort: "high",
      })
      expect(getSavedPrefsForConnect("codex").configValues).toEqual({
        model: "gpt-5.3-codex",
        effort: "high",
      })
    })

    it("applies with no saved default at all", () => {
      setConnectSelection("ask-1", "claude_code", { model: "opus" })
      expect(getSavedPrefsForConnect("claude_code", "ask-1")).toEqual({
        modeId: null,
        configValues: { model: "opus" },
      })
    })

    it("is ignored for another agent, and gone once cleared", () => {
      setConnectSelection("ask-1", "claude_code", { model: "opus" })
      expect(getSavedPrefsForConnect("codex", "ask-1").configValues).toBeNull()

      clearConnectSelection("ask-1")
      expect(
        getSavedPrefsForConnect("claude_code", "ask-1").configValues
      ).toBeNull()
    })

    it("treats an empty selection as none", () => {
      setConnectSelection("ask-1", "claude_code", { model: "opus" })
      setConnectSelection("ask-1", "claude_code", {})
      expect(
        getSavedPrefsForConnect("claude_code", "ask-1").configValues
      ).toBeNull()
    })
  })

  describe("last selected agent", () => {
    it("persists and clears valid built-in and custom agents", () => {
      expect(getSavedLastAgent()).toBeNull()

      saveLastSelectedAgent("claude_code")
      expect(getSavedLastAgent()).toBe("claude_code")

      saveLastSelectedAgent("custom:my-agent")
      expect(getSavedLastAgent()).toBe("custom:my-agent")

      clearLastSelectedAgent()
      expect(getSavedLastAgent()).toBeNull()
    })

    it("migrates retired custom:kiro-cli to kiro and rejects invalid values", () => {
      localStorage.setItem("codeg:last-selected-agent", "custom:kiro-cli")
      expect(getSavedLastAgent()).toBe("kiro")

      localStorage.setItem("codeg:last-selected-agent", "not_a_real_agent")
      expect(getSavedLastAgent()).toBeNull()

      localStorage.setItem("codeg:last-selected-agent", "custom:   ")
      expect(getSavedLastAgent()).toBeNull()

      saveLastSelectedAgent("claude_code")
      saveLastSelectedAgent("invalid_agent" as never)
      expect(getSavedLastAgent()).toBe("claude_code")
    })
  })

  describe("selector prefs subscription", () => {
    it("notifies subscribers and bumps version on config saves", () => {
      const before = getSelectorPrefsVersion()
      let calls = 0
      const unsub = subscribeSelectorPrefs(() => {
        calls += 1
      })
      saveConfigPreference("codex", "model", "gpt-5.4")
      expect(getSelectorPrefsVersion()).toBe(before + 1)
      expect(calls).toBe(1)

      unsub()
      saveConfigPreference("codex", "effort", "high")
      expect(getSelectorPrefsVersion()).toBe(before + 2)
      expect(calls).toBe(1)
    })
  })

  describe("applyConfigValuesToOptions", () => {
    const sampleOptions = (): SessionConfigOptionInfo[] => [
      {
        id: "model",
        name: "Model",
        description: null,
        category: "model",
        kind: {
          type: "select",
          current_value: "m1",
          options: [{ value: "m1", name: "M1", description: null }],
          groups: [
            {
              group: "g1",
              name: "G1",
              options: [{ value: "m2", name: "M2", description: null }],
            },
          ],
        },
      },
      {
        id: "auto_approve",
        name: "Auto",
        description: null,
        category: null,
        kind: {
          type: "boolean",
          current_value: false,
        },
      },
    ]

    it("overlays offered select (flat or grouped) and boolean values", () => {
      const base = sampleOptions()
      const next = applyConfigValuesToOptions(base, {
        model: "m2",
        auto_approve: "true",
      })
      expect(next).not.toBe(base)
      expect(next[0].kind.current_value).toBe("m2")
      expect(next[1].kind.current_value).toBe(true)
      expect(base[0].kind.current_value).toBe("m1")
      expect(base[1].kind.current_value).toBe(false)
    })

    it("returns the exact same reference when nothing changes or values are unoffered", () => {
      const base = sampleOptions()
      expect(applyConfigValuesToOptions(base, null)).toBe(base)
      expect(
        applyConfigValuesToOptions(base, {
          model: "retired-model",
          auto_approve: "maybe",
        })
      ).toBe(base)
      expect(
        applyConfigValuesToOptions(base, {
          model: "m1",
          auto_approve: "false",
        })
      ).toBe(base)
    })
  })
})
