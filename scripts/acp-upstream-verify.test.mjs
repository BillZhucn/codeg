import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

import {
  ANTIGRAVITY_PLATFORMS,
  AcpStdioClient,
  applyBumpToRepo,
  assertInsideSandbox,
  buildBumpBranchName,
  compareSemver,
  compareSmokeResults,
  extractCodexNestedVersion,
  extractNodeFloor,
  incrementPatchSemver,
  isStableSemver,
  parsePinnedRegistry,
  renderPrBody,
  renderReport,
  resolveAntigravityAssetForVersion,
  resolveTarCommand,
  runCheck,
  runSingleSmoke,
} from "./acp-upstream-verify.mjs"
import { validateTopicBranch } from "./fork-pr-workflow.mjs"

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(SCRIPT_DIR, "..")

const REGISTRY_REL = "src-tauri/crates/codeg-core/src/acp/registry.rs"
const LATEST_RELEASE_REL =
  "src-tauri/crates/codeg-acp/src/acp/latest_release.rs"
const PREFLIGHT_REL = "src-tauri/crates/codeg-acp/src/acp/preflight.rs"

function makeFixtureRepo(eol = "\n") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codeg-acp-fixture-"))
  const copy = (rel) => {
    const src = path.join(REPO_ROOT, rel)
    const dst = path.join(root, rel)
    fs.mkdirSync(path.dirname(dst), { recursive: true })
    const normalized = fs.readFileSync(src, "utf8").replace(/\r?\n/g, eol)
    fs.writeFileSync(dst, normalized, "utf8")
  }
  copy(REGISTRY_REL)
  copy(LATEST_RELEASE_REL)
  copy(PREFLIGHT_REL)
  copy("src-tauri/crates/codeg-core/src/agents/catalog/data/antigravity.json")
  return root
}

// Keep the historical adapter updater covered on an explicit fixture,
// independent of the live native registry.
function legacyFixture(eol) {
  const root = makeFixtureRepo(eol)
  const reg = path.join(root, REGISTRY_REL)
  let rust = fs.readFileSync(reg, "utf8")
  rust += 'pub const CODEX_NESTED_VERSION_FALLBACK: &str = "0.180.0";' + eol
  const packages = []
  for (const [kind, pkg] of [
    ["Codex", "codex-acp"],
    ["ClaudeCode", "claude-agent-acp"],
  ]) {
    const spec = "@agentclientprotocol/" + pkg + "@1.0.0"
    const pos = rust.indexOf("AgentType::" + kind + " => AcpAgentMeta {")
    assert.ok(pos >= 0)
    rust =
      rust.slice(0, pos) +
      rust
        .slice(pos)
        .replace(
          /distribution: AgentDistribution::Native \{[^}]+\}/,
          'distribution: AgentDistribution::Npx { version: "1.0.0", package: "' +
            spec +
            '", node_required: Some("20.0.0"), }'
        )
    rust +=
      "assert_npx_version(AgentType::" +
      kind +
      ', "1.0.0", "' +
      spec +
      '", Some("20.0.0"));' +
      eol
    packages.push(JSON.stringify(spec))
  }
  fs.writeFileSync(reg, rust)
  fs.writeFileSync(path.join(root, PREFLIGHT_REL), packages.join(eol))
  return root
}

function makeFakeDigest(ch) {
  return ch.repeat(64)
}

test("parsePinnedRegistry parses live repository registry.rs cleanly", () => {
  const registryText = fs.readFileSync(
    path.join(REPO_ROOT, REGISTRY_REL),
    "utf8"
  )
  const parsed = parsePinnedRegistry(registryText)

  assert.ok(isStableSemver(parsed.antigravity.version))
  for (const spec of ANTIGRAVITY_PLATFORMS) {
    const entry = parsed.antigravity.platforms[spec.platform]
    assert.ok(entry, `missing ${spec.platform}`)
    assert.match(entry.url, new RegExp(parsed.antigravity.version))
    assert.match(entry.sha256, /^[0-9a-f]{64}$/)
  }

  assert.deepEqual(Object.keys(parsed), ["antigravity"])
  for (const [kind, protocol] of [
    ["codex", "native_codex"],
    ["claude_code", "native_claude"],
    ["antigravity", "acp"],
  ]) {
    const catalog = JSON.parse(
      fs.readFileSync(
        path.join(
          REPO_ROOT,
          "src-tauri/crates/codeg-core/src/agents/catalog/data",
          kind + ".json"
        ),
        "utf8"
      )
    )
    assert.equal(catalog.protocol, protocol)
    if (kind === "antigravity")
      assert.equal(catalog.tested_version, parsed.antigravity.version)
    else {
      const manifest = JSON.parse(
        fs.readFileSync(
          path.join(
            REPO_ROOT,
            "src-tauri/crates/codeg-core/src/agents/manifest/bundled.json"
          ),
          "utf8"
        )
      )
      assert.equal(manifest.agents[kind][0].tested, catalog.tested_version)
    }
  }
})

test("version, node floor, nested version, and branch helpers behave strictly", () => {
  assert.equal(isStableSemver("1.6.1"), true)
  assert.equal(isStableSemver("v2.17.0"), true)
  assert.equal(isStableSemver("1.6.1-rc.1"), false)
  assert.equal(isStableSemver("latest"), false)

  assert.equal(compareSemver("1.6.1", "1.5.32"), 1)
  assert.equal(compareSemver("1.5.32", "1.6.1"), -1)
  assert.equal(compareSemver("v2.16.1", "2.16.1"), 0)

  assert.equal(incrementPatchSemver("1.6.1"), "1.6.2")
  assert.equal(incrementPatchSemver("1.6.1", 2), "1.6.3")
  assert.equal(incrementPatchSemver("v1.5.32", 1), "1.5.33")
  assert.throws(() => incrementPatchSemver("1.6.1-rc.1"))
  assert.throws(() => incrementPatchSemver("latest"))
  assert.throws(() => incrementPatchSemver("1.6.1", 0))
  assert.throws(() => incrementPatchSemver("1.6.1", 1.5))

  assert.equal(extractNodeFloor(">=22"), "22.0.0")
  assert.equal(extractNodeFloor(">=20.3.0"), "20.3.0")
  assert.equal(extractNodeFloor("invalid"), null)

  assert.equal(extractCodexNestedVersion("^0.178.0"), "0.178.0")
  assert.equal(extractCodexNestedVersion("~0.179.1"), "0.179.1")
  assert.equal(extractCodexNestedVersion("workspace:*"), null)

  for (const [agent, ver] of [
    ["antigravity", "v1.6.1"],
    ["codex", "2.17.0"],
    ["claude", "0.119.0"],
  ]) {
    const branch = buildBumpBranchName(agent, ver)
    assert.equal(validateTopicBranch(branch), branch)
  }
})

test("resolveTarCommand selects Windows System32 bsdtar and falls back cleanly", () => {
  assert.equal(
    resolveTarCommand(
      "win32",
      { SystemRoot: "C:\\Windows" },
      (p) => p === "C:\\Windows\\System32\\tar.exe"
    ),
    "C:\\Windows\\System32\\tar.exe"
  )
  assert.equal(
    resolveTarCommand(
      "win32",
      { windir: "D:\\Win" },
      (p) => p === "D:\\Win\\System32\\tar.exe"
    ),
    "D:\\Win\\System32\\tar.exe"
  )
  assert.equal(
    resolveTarCommand(
      "win32",
      {},
      (p) => p === "C:\\Windows\\System32\\tar.exe"
    ),
    "C:\\Windows\\System32\\tar.exe"
  )
  assert.equal(
    resolveTarCommand("win32", { SystemRoot: "C:\\Windows" }, () => false),
    "tar.exe"
  )
  assert.equal(
    resolveTarCommand("linux", {}, () => true),
    "tar"
  )
  assert.equal(
    resolveTarCommand("darwin", {}, () => true),
    "tar"
  )
})

test("assertInsideSandbox rejects escapes, repo root, home dir, and prod config dirs", () => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "codeg-sbx-test-"))
  const home = path.join(sandbox, "fake-home")
  const root = path.join(sandbox, "isolated")
  const repo = path.join(sandbox, "repo")
  const outsideDir = path.join(sandbox, "outside")
  fs.mkdirSync(root, { recursive: true })
  fs.mkdirSync(outsideDir, { recursive: true })
  try {
    const inside = path.join(root, "state", "antigravity")
    assert.equal(
      assertInsideSandbox(inside, root, { repoRoot: repo, homeDir: home }),
      path.resolve(inside)
    )
    const leadingDots = path.join(root, "..leading-dots.txt")
    assert.equal(
      assertInsideSandbox(leadingDots, root, { repoRoot: repo, homeDir: home }),
      path.resolve(leadingDots)
    )
    if (process.platform === "win32") {
      const extended = `\\\\?\\${path.resolve(inside)}`
      assert.equal(
        assertInsideSandbox(extended, root, { repoRoot: repo, homeDir: home }),
        path.resolve(inside)
      )
    }
    const escapeLink = path.join(root, "escape-link")
    let symlinkCreated = false
    try {
      fs.symlinkSync(outsideDir, escapeLink, "dir")
      symlinkCreated = true
    } catch (err) {
      if (err?.code !== "EPERM" && err?.code !== "EACCES") {
        throw err
      }
    }
    if (symlinkCreated) {
      assert.throws(
        () =>
          assertInsideSandbox(path.join(escapeLink, "secret.txt"), root, {
            repoRoot: repo,
            homeDir: home,
          }),
        /Sandbox violation/
      )
    }
    assert.throws(
      () =>
        assertInsideSandbox(path.join(root, "..", "escape"), root, {
          repoRoot: repo,
          homeDir: home,
        }),
      /Sandbox violation/
    )
    assert.throws(
      () => assertInsideSandbox(home, home, { repoRoot: repo, homeDir: home }),
      /Sandbox violation/
    )
    assert.throws(
      () =>
        assertInsideSandbox(path.join(home, ".gemini", "x"), home, {
          repoRoot: repo,
          homeDir: home,
        }),
      /Sandbox violation/
    )
    assert.throws(
      () => assertInsideSandbox(repo, repo, { repoRoot: repo, homeDir: home }),
      /Sandbox violation/
    )
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true })
  }
})

test("runCheck marks updates accurately and requires all 6 Antigravity digests", async () => {
  const completeAssets = ANTIGRAVITY_PLATFORMS.map((spec, idx) => ({
    name: spec.asset,
    browser_download_url: `https://github.com/google-antigravity/antigravity-cli/releases/download/9.9.9/${spec.asset}`,
    digest: `sha256:${makeFakeDigest(String(idx))}`,
  }))
  const report = await runCheck({
    agent: "all",
    repoRoot: REPO_ROOT,
    fetchJsonFn: async (url) => {
      if (url.includes("antigravity-cli")) {
        return {
          tag_name: "9.9.9",
          draft: false,
          prerelease: false,
          html_url: "https://example.test/agy/9.9.9",
          published_at: "2026-12-20T00:00:00Z",
          body: "New release",
          assets: completeAssets,
        }
      }
      if (url.includes("codex-acp")) {
        return {
          version: "9.1.0",
          engines: { node: ">=22" },
          dependencies: { "@openai/codex": "^0.999.0" },
        }
      }
      return {
        version: "0.0.1",
        engines: { node: ">=22" },
        dependencies: { "@anthropic-ai/claude-agent-sdk": "0.1.0" },
      }
    },
    fetchNotesFn: async () => ({
      url: "https://example.test/notes",
      publishedAt: "2026-12-20T00:00:00Z",
      body: "notes",
    }),
  })
  assert.equal(report.agents.antigravity.updateAvailable, true)
  assert.deepEqual(Object.keys(report.agents), ["antigravity"])
  for (const name of ["codex", "claude"]) {
    await assert.rejects(
      runCheck({ agent: name, repoRoot: REPO_ROOT }),
      /Unsupported agent/
    )
    assert.throws(
      () =>
        applyBumpToRepo({
          agent: name,
          entry: { updateAvailable: true, latestVersion: "9.0.0" },
        }),
      /Native CLI/
    )
  }

  const missingDigestReport = await runCheck({
    agent: "antigravity",
    repoRoot: REPO_ROOT,
    fetchJsonFn: async () => ({
      tag_name: "9.9.9",
      draft: false,
      prerelease: false,
      assets: completeAssets.slice(0, 5),
    }),
  })
  assert.equal(missingDigestReport.agents.antigravity.updateAvailable, false)
  assert.equal(missingDigestReport.agents.antigravity.missingAssets.length, 1)
})

test("applyBumpToRepo updates antigravity, codex, and claude preserving EOL and no BOM", () => {
  for (const eol of ["\r\n", "\n"]) {
    const fixture = legacyFixture(eol)
    try {
      const initialPinned = parsePinnedRegistry(
        fs.readFileSync(path.join(fixture, REGISTRY_REL), "utf8")
      )
      const agyPlatforms = {}
      ANTIGRAVITY_PLATFORMS.forEach((spec, idx) => {
        agyPlatforms[spec.platform] = {
          platform: spec.platform,
          url: `https://github.com/google-antigravity/antigravity-cli/releases/download/9.9.9/${spec.asset}`,
          sha256: makeFakeDigest(String(idx)),
        }
      })
      applyBumpToRepo({
        agent: "antigravity",
        repoRoot: fixture,
        entry: {
          agent: "antigravity",
          pinnedVersion: initialPinned.antigravity.version,
          updateAvailable: true,
          latestVersion: "9.9.9",
          platforms: agyPlatforms,
        },
      })

      applyBumpToRepo({
        agent: "codex",
        repoRoot: fixture,
        entry: {
          agent: "codex",
          pinnedVersion: initialPinned.codex.version,
          updateAvailable: true,
          latestVersion: "9.1.0",
          nodeFloor: "22.0.0",
          nestedVersion: "0.999.0",
        },
      })

      applyBumpToRepo({
        agent: "claude",
        repoRoot: fixture,
        entry: {
          agent: "claude",
          pinnedVersion: initialPinned.claude.version,
          updateAvailable: true,
          latestVersion: "9.2.0",
          nodeFloor: "22.0.0",
        },
      })

      const regBuf = fs.readFileSync(path.join(fixture, REGISTRY_REL))
      assert.notDeepEqual([regBuf[0], regBuf[1], regBuf[2]], [0xef, 0xbb, 0xbf])
      const regText = regBuf.toString("utf8")
      if (eol === "\r\n") {
        assert.ok(regText.includes("\r\n"))
        assert.equal(regText.replace(/\r\n/g, "").includes("\n"), false)
      } else {
        assert.equal(regText.includes("\r\n"), false)
      }
      const reparsed = parsePinnedRegistry(regText)
      assert.equal(reparsed.antigravity.version, "9.9.9")
      assert.equal(
        JSON.parse(
          fs.readFileSync(
            path.join(
              fixture,
              "src-tauri/crates/codeg-core/src/agents/catalog/data/antigravity.json"
            ),
            "utf8"
          )
        ).tested_version,
        "9.9.9"
      )
      assert.equal(reparsed.codex.version, "9.1.0")
      assert.equal(reparsed.codex.nodeRequired, "22.0.0")
      assert.equal(reparsed.codex.nestedVersionFallback, "0.999.0")
      assert.equal(reparsed.claude.version, "9.2.0")

      const latestBuf = fs.readFileSync(path.join(fixture, LATEST_RELEASE_REL))
      assert.notDeepEqual(
        [latestBuf[0], latestBuf[1], latestBuf[2]],
        [0xef, 0xbb, 0xbf]
      )
      const latestText = latestBuf.toString("utf8")
      if (eol === "\r\n") {
        assert.ok(latestText.includes("\r\n"))
        assert.equal(latestText.replace(/\r\n/g, "").includes("\n"), false)
      } else {
        assert.equal(latestText.includes("\r\n"), false)
      }
      assert.match(latestText, /assert_eq!\(pin, "9\.9\.9"\);/)
      assert.match(latestText, /releases\/download\/9\.9\.9\//)

      const offerStart = latestText.indexOf(
        "fn a_github_release_is_offered_only_with_this_platforms_archive()"
      )
      const offerEnd = latestText.indexOf(
        "fn parses_a_github_release_payload()"
      )
      const offerBlock = latestText.slice(offerStart, offerEnd)
      const prevNext = incrementPatchSemver(
        initialPinned.antigravity.version,
        1
      )
      const prevMismatch = incrementPatchSemver(
        initialPinned.antigravity.version,
        2
      )
      assert.equal(offerBlock.includes(`"${prevNext}"`), false)
      assert.equal(offerBlock.includes(`/download/${prevNext}/`), false)
      assert.equal(offerBlock.includes(`"${prevMismatch}"`), false)
      assert.match(
        offerBlock,
        /let next = apply_custom_version_to_url\(pinned_url, pin, "9\.9\.10"\);/
      )
      assert.match(
        offerBlock,
        /releases\/download\/9\.9\.10\/agy_cli_other_platform\.zip/
      )
      assert.match(
        offerBlock,
        /&github_release\("9\.9\.10", &\[other, &next\]\)/
      )
      assert.match(offerBlock, /offer\("9\.9\.10"\)/)
      assert.match(offerBlock, /&github_release\("9\.9\.10", &\[other\]\)/)
      assert.match(
        offerBlock,
        /github_offer\(pin, pinned_url, &github_release\("9\.9\.11", &\[&next\]\)\)/
      )
      assert.match(
        offerBlock,
        /let mut pre = github_release\("9\.9\.10", &\[&next\]\);/
      )
      assert.match(
        offerBlock,
        /let mut draft = github_release\("9\.9\.10", &\[&next\]\);/
      )

      const preflightText = fs.readFileSync(
        path.join(fixture, PREFLIGHT_REL),
        "utf8"
      )
      assert.match(preflightText, /"@agentclientprotocol\/codex-acp@9\.1\.0"/)
      assert.match(
        preflightText,
        /"@agentclientprotocol\/claude-agent-acp@9\.2\.0"/
      )

      // Fail closed when digest is invalid.
      assert.throws(() =>
        applyBumpToRepo({
          agent: "antigravity",
          repoRoot: fixture,
          entry: {
            agent: "antigravity",
            pinnedVersion: "9.9.9",
            updateAvailable: true,
            latestVersion: "10.0.0",
            platforms: {},
          },
        })
      )

      // Fail closed on missing pinnedVersion, stale pin, or non-upgrade.
      assert.throws(
        () =>
          applyBumpToRepo({
            agent: "codex",
            repoRoot: fixture,
            entry: {
              agent: "codex",
              updateAvailable: true,
              latestVersion: "9.2.0",
            },
          }),
        /Missing pinnedVersion/
      )
      assert.throws(
        () =>
          applyBumpToRepo({
            agent: "codex",
            repoRoot: fixture,
            entry: {
              agent: "codex",
              pinnedVersion: initialPinned.codex.version,
              updateAvailable: true,
              latestVersion: "9.2.0",
            },
          }),
        /Stale check report/
      )
      assert.throws(
        () =>
          applyBumpToRepo({
            agent: "codex",
            repoRoot: fixture,
            entry: {
              agent: "codex",
              pinnedVersion: "9.1.0",
              updateAvailable: true,
              latestVersion: "9.0.0",
            },
          }),
        /not newer than pinned/
      )
    } finally {
      fs.rmSync(fixture, { recursive: true, force: true })
    }
  }
})

test("applyBumpToRepo handles +0.0.1 Antigravity patch bump without fixture collisions", () => {
  const fixture = makeFixtureRepo("\n")
  try {
    const initialPinned = parsePinnedRegistry(
      fs.readFileSync(path.join(fixture, REGISTRY_REL), "utf8")
    )
    const nextPin = incrementPatchSemver(initialPinned.antigravity.version, 1)
    const expectedNext = incrementPatchSemver(nextPin, 1)
    const expectedMismatch = incrementPatchSemver(nextPin, 2)
    const agyPlatforms = {}
    ANTIGRAVITY_PLATFORMS.forEach((spec, idx) => {
      agyPlatforms[spec.platform] = {
        platform: spec.platform,
        url: `https://github.com/google-antigravity/antigravity-cli/releases/download/${nextPin}/${spec.asset}`,
        sha256: makeFakeDigest(String(idx)),
      }
    })
    applyBumpToRepo({
      agent: "antigravity",
      repoRoot: fixture,
      entry: {
        agent: "antigravity",
        pinnedVersion: initialPinned.antigravity.version,
        updateAvailable: true,
        latestVersion: nextPin,
        platforms: agyPlatforms,
      },
    })

    const latestText = fs.readFileSync(
      path.join(fixture, LATEST_RELEASE_REL),
      "utf8"
    )
    const offerStart = latestText.indexOf(
      "fn a_github_release_is_offered_only_with_this_platforms_archive()"
    )
    const offerEnd = latestText.indexOf("fn parses_a_github_release_payload()")
    const offerBlock = latestText.slice(offerStart, offerEnd)
    const nextCount = (
      offerBlock.match(new RegExp(expectedNext.replaceAll(".", "\\."), "g")) ??
      []
    ).length
    const mismatchCount = (
      offerBlock.match(
        new RegExp(expectedMismatch.replaceAll(".", "\\."), "g")
      ) ?? []
    ).length
    assert.equal(nextCount, 7)
    assert.equal(mismatchCount, 1)
    assert.equal(offerBlock.includes(`"${nextPin}"`), false)
    assert.equal(offerBlock.includes(`/download/${nextPin}/`), false)
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true })
  }
})

test("applyBumpToRepo fails closed and leaves files untouched when offer test assertion is missing", () => {
  const fixture = makeFixtureRepo("\n")
  try {
    const regAbs = path.join(fixture, REGISTRY_REL)
    const latestAbs = path.join(fixture, LATEST_RELEASE_REL)
    const origReg = fs.readFileSync(regAbs, "utf8")
    const initialPinned = parsePinnedRegistry(origReg)
    const origLatest = fs.readFileSync(latestAbs, "utf8")
    const corruptedLatest = origLatest.replace(
      /let mut draft = github_release\("[^"]+", &\[&next\]\);/,
      "let mut draft = github_release(pin, &[&next]);"
    )
    assert.notEqual(corruptedLatest, origLatest)
    fs.writeFileSync(latestAbs, corruptedLatest, "utf8")

    const agyPlatforms = {}
    ANTIGRAVITY_PLATFORMS.forEach((spec, idx) => {
      agyPlatforms[spec.platform] = {
        platform: spec.platform,
        url: `https://github.com/google-antigravity/antigravity-cli/releases/download/9.9.9/${spec.asset}`,
        sha256: makeFakeDigest(String(idx)),
      }
    })

    assert.throws(
      () =>
        applyBumpToRepo({
          agent: "antigravity",
          repoRoot: fixture,
          entry: {
            agent: "antigravity",
            pinnedVersion: initialPinned.antigravity.version,
            updateAvailable: true,
            latestVersion: "9.9.9",
            platforms: agyPlatforms,
          },
        }),
      /Expected exactly 1 match for latest_release offer test draft/
    )

    assert.equal(fs.readFileSync(regAbs, "utf8"), origReg)
    assert.equal(fs.readFileSync(latestAbs, "utf8"), corruptedLatest)
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true })
  }
})

test("end-to-end isolated stdio ACP smoke verifies mock gateway, MCP, tools, reload, and regressions", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "codeg-fake-acp-"))
  const fakeAdapterPath = path.join(tmpDir, "fake-acp.mjs")
  const fakeAdapterSrc = `
import fs from "node:fs"
import path from "node:path"
import readline from "node:readline"
import { spawn } from "node:child_process"

const args = process.argv.slice(2)
if (args.includes("--version")) {
  console.log("fake-antigravity 1.6.1")
  process.exit(0)
}
const gIdx = args.indexOf("--gemini-dir")
const geminiDir = gIdx >= 0 ? args[gIdx + 1] : process.cwd()
if (process.env.GEMINI_HOME) {
  console.error("GEMINI_HOME must be unset")
  process.exit(2)
}
const gwUrl = process.env.AGY_LLM_GATEWAY_URL
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n")
let nextSrvId = 1
const srvPending = new Map()
const askClient = (method, params) => new Promise((resolve, reject) => {
  const id = "srv-" + (nextSrvId++)
  srvPending.set(id, { resolve, reject })
  send({ jsonrpc: "2.0", id, method, params })
})

const callGateway = async (messages, tools) => {
  const res = await fetch(gwUrl + "/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: "gpt-5", stream: false, messages, tools }),
  })
  return res.json()
}

rl.on("line", async (line) => {
  const msg = JSON.parse(line)
  if (msg.id && !msg.method && srvPending.has(msg.id)) {
    const p = srvPending.get(msg.id)
    srvPending.delete(msg.id)
    if (msg.error) p.reject(new Error(msg.error.message))
    else p.resolve(msg.result)
    return
  }
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "Fake Antigravity", version: "1.6.1" },
        agentCapabilities: { loadSession: true, promptCapabilities: { image: true } },
      },
    })
  } else if (msg.method === "session/new") {
    const mcp = msg.params.mcpServers?.[0]
    if (mcp) {
      const child = spawn(mcp.command, mcp.args, { stdio: ["pipe", "pipe", "pipe"] })
      await new Promise((resolve, reject) => {
        const mrl = readline.createInterface({ input: child.stdout })
        mrl.once("line", (l) => {
          const parsed = JSON.parse(l)
          child.kill()
          if (parsed.result?.serverInfo?.name === "codeg-smoke-mcp") resolve()
          else reject(new Error("bad mcp"))
        })
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) + "\\n")
      })
    }
    const sid = "sess-smoke-1"
    fs.mkdirSync(path.join(geminiDir, "antigravity-cli", "brain", sid), { recursive: true })
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: sid,
        modes: { availableModes: [{ id: "default" }] },
        configOptions: [{ id: "model" }],
      },
    })
  } else if (msg.method === "session/prompt") {
    const sid = msg.params.sessionId
    const text = msg.params.prompt?.[0]?.text ?? ""
    if (text.includes("SMOKE_TOOL_TEST")) {
      const first = await callGateway(
        [{ role: "user", content: text }],
        [{ type: "function", function: { name: "read_file" } }]
      )
      const tc = first.choices[0].message.tool_calls[0]
      const tcArgs = JSON.parse(tc.function.arguments)
      await askClient("session/request_permission", {
        sessionId: sid,
        options: [{ optionId: "allow", kind: "allow_once" }],
      })
      const fileRes = await askClient("fs/read_text_file", { path: tcArgs.Path })
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: { sessionUpdate: "tool_call", toolCallId: tc.id, title: "read_file" },
        },
      })
      const second = await callGateway([
        { role: "user", content: text },
        first.choices[0].message,
        { role: "tool", tool_call_id: tc.id, content: fileRes.content },
      ])
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: second.choices[0].message.content },
          },
        },
      })
    } else {
      const data = await callGateway([{ role: "user", content: text }])
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: data.choices[0].message.content },
          },
        },
      })
    }
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } })
  } else if (msg.method === "session/load") {
    const exists = fs.existsSync(path.join(geminiDir, "antigravity-cli", "brain", msg.params.sessionId))
    if (!exists) {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32002, message: "missing" } })
    } else {
      send({ jsonrpc: "2.0", id: msg.id, result: {} })
    }
  }
})
`
  fs.writeFileSync(fakeAdapterPath, fakeAdapterSrc, "utf8")
  try {
    const result = await runSingleSmoke({
      agent: "antigravity",
      version: "1.6.1",
      label: "candidate",
      launchSpec: {
        command: process.execPath,
        argsPrefix: [fakeAdapterPath],
        sha256Verified: true,
      },
      requestTimeoutMs: 15_000,
    })
    assert.equal(result.ok, true, JSON.stringify(result.steps))
    const cmpOk = compareSmokeResults(result, result)
    assert.equal(cmpOk.ok, true)

    const regressed = {
      ...result,
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: { image: false },
      },
    }
    const cmpFail = compareSmokeResults(result, regressed)
    assert.equal(cmpFail.ok, false)
    assert.match(cmpFail.regressions[0], /promptCapabilities\.image/)

    const failedBaseline = {
      ...result,
      ok: false,
      agentCapabilities: null,
      steps: [{ name: "initialize", ok: false, detail: "timeout" }],
    }
    const cmpBadBase = compareSmokeResults(failedBaseline, result)
    assert.equal(cmpBadBase.ok, false)
    assert.match(cmpBadBase.regressions[0], /Baseline failed/)

    const withSessionCaps = {
      ...result,
      agentCapabilities: {
        loadSession: true,
        sessionCapabilities: { resume: {}, fork: {}, close: {} },
      },
    }
    const droppedSessionCaps = {
      ...result,
      agentCapabilities: {
        loadSession: true,
        sessionCapabilities: { close: {} },
      },
    }
    const cmpObjCap = compareSmokeResults(withSessionCaps, droppedSessionCaps)
    assert.equal(cmpObjCap.ok, false)
    assert.ok(
      cmpObjCap.regressions.includes(
        "Dropped agentCapabilities.sessionCapabilities.resume"
      )
    )
    assert.ok(
      cmpObjCap.regressions.includes(
        "Dropped agentCapabilities.sessionCapabilities.fork"
      )
    )

    // Expanding an empty object capability to a populated object is not a drop.
    const expandedSessionCaps = {
      ...result,
      agentCapabilities: {
        loadSession: true,
        sessionCapabilities: { resume: { v: 1 }, fork: {}, close: {} },
      },
    }
    assert.equal(
      compareSmokeResults(withSessionCaps, expandedSessionCaps).ok,
      true
    )
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test("resolveAntigravityAssetForVersion rejects mismatched version overrides", () => {
  const pinned = {
    antigravity: {
      version: "1.5.32",
      platforms: {
        "linux-x86_64": {
          url: "https://github.com/google-antigravity/antigravity-cli/releases/download/1.5.32/agy_cli_linux_x64.tar.gz",
          sha256: makeFakeDigest("1"),
        },
      },
    },
  }
  const entry = {
    latestVersion: "1.6.1",
    platforms: {
      "linux-x86_64": {
        url: "https://github.com/google-antigravity/antigravity-cli/releases/download/1.6.1/agy_cli_linux_x64.tar.gz",
        sha256: makeFakeDigest("2"),
      },
    },
  }
  assert.equal(
    resolveAntigravityAssetForVersion({
      version: "1.5.32",
      hostPlatform: "linux-x86_64",
      pinned,
      entry,
    }).sha256,
    makeFakeDigest("1")
  )
  assert.equal(
    resolveAntigravityAssetForVersion({
      version: "1.6.1",
      hostPlatform: "linux-x86_64",
      pinned,
      entry,
    }).sha256,
    makeFakeDigest("2")
  )
  assert.throws(
    () =>
      resolveAntigravityAssetForVersion({
        version: "9.9.9",
        hostPlatform: "linux-x86_64",
        pinned,
        entry,
      }),
    /No matching Antigravity asset metadata/
  )
  assert.throws(
    () =>
      resolveAntigravityAssetForVersion({
        version: "1.6.1",
        hostPlatform: "linux-x86_64",
        pinned,
        entry: {
          latestVersion: "1.6.1",
          platforms: {
            "linux-x86_64": {
              url: "https://github.com/google-antigravity/antigravity-cli/releases/download/1.5.32/agy_cli_linux_x64.tar.gz",
              sha256: makeFakeDigest("2"),
            },
          },
        },
      }),
    /No matching Antigravity asset metadata/
  )
})

test("runSingleSmoke completes cleanly without hanging when executable fails to spawn", async () => {
  const result = await runSingleSmoke({
    agent: "antigravity",
    version: "1.6.1",
    label: "candidate",
    launchSpec: {
      command: path.join(os.tmpdir(), "nonexistent-codeg-acp-binary-xyz"),
      argsPrefix: [],
      sha256Verified: true,
    },
    requestTimeoutMs: 5_000,
  })
  assert.equal(result.ok, false)
  assert.ok(result.steps.some((s) => s.name === "fatal" && !s.ok))
})

test("renderReport and renderPrBody produce structured template-aligned markdown", () => {
  const platforms = {}
  for (const spec of ANTIGRAVITY_PLATFORMS) {
    platforms[spec.platform] = {
      platform: spec.platform,
      url: `https://example.test/${spec.asset}`,
      sha256: makeFakeDigest("a"),
    }
  }
  const checkReport = {
    checkedAt: "2026-12-20T08:00:00Z",
    agents: {
      antigravity: {
        agent: "antigravity",
        displayName: "Google Antigravity",
        pinnedVersion: "1.5.32",
        latestVersion: "1.6.1",
        releaseUrl:
          "https://github.com/google-antigravity/antigravity-cli/releases/tag/1.6.1",
        releaseNotes: "- Fixed cwd on session/load\n- Improved Windows proxy",
        updateAvailable: true,
        platforms,
      },
    },
  }
  const smokeReports = [
    {
      agent: "antigravity",
      os: "linux",
      arch: "x64",
      baselineVersion: "1.5.32",
      candidateVersion: "1.6.1",
      ok: true,
      regressions: [],
      notes: ["Added configOption: foo"],
    },
  ]
  const md = renderReport({ checkReport, smokeReports })
  assert.match(md, /Google Antigravity/)
  assert.match(md, /1\.6\.1/)
  assert.match(md, /Added configOption: foo/)

  const prBody = renderPrBody({
    agent: "antigravity",
    entry: checkReport.agents.antigravity,
    smokeReports,
  })
  assert.match(prBody, /## 用户可见变更（中文摘要）/)
  assert.match(prBody, /## 技术改动明细/)
  assert.match(prBody, /## 验证与测试/)
  assert.match(prBody, /## AI 协作信息/)
  assert.match(prBody, /windows-x86_64/)
})

function isPidAlive(pid) {
  if (!pid || typeof pid !== "number") return false
  try {
    process.kill(pid, 0)
  } catch (err) {
    return err?.code === "EPERM"
  }
  if (process.platform === "linux") {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8")
      const closeParen = stat.lastIndexOf(")")
      if (closeParen !== -1) {
        const state = stat.slice(closeParen + 2, closeParen + 3)
        if (state === "Z") return false
      }
    } catch {
      return false
    }
  }
  return true
}

test("AcpStdioClient.close reaps grandchild processes", async () => {
  const grandchildScript = "setInterval(() => {}, 10000)"
  const parentScript =
    process.platform === "win32"
      ? [
          "const { spawn } = require('node:child_process')",
          `const child = spawn(process.execPath, ['-e', ${JSON.stringify(grandchildScript)}], { stdio: 'ignore', windowsHide: true })`,
          "console.log(JSON.stringify({ method: 'grandchild', params: { pid: child.pid } }))",
          "process.stdin.resume()",
          "process.stdin.on('end', () => {})",
          "setInterval(() => {}, 10000)",
        ].join("\n")
      : [
          "const { spawn } = require('node:child_process')",
          `const child = spawn(process.execPath, ['-e', ${JSON.stringify(grandchildScript)}], { stdio: 'ignore' })`,
          "console.log(JSON.stringify({ method: 'grandchild', params: { pid: child.pid } }))",
          "process.on('SIGTERM', () => {})",
          "process.exit(0)",
        ].join("\n")

  const client = new AcpStdioClient(process.execPath, ["-e", parentScript], {
    cwd: os.tmpdir(),
    env: process.env,
    sandboxRoot: os.tmpdir(),
    gracefulExitMs: 150,
    sigtermTimeoutMs: 250,
    sigkillTimeoutMs: 1000,
  })
  let grandchildPid = null
  try {
    const deadline = Date.now() + 5000
    while (Date.now() < deadline) {
      const note = client.notifications.find((n) => n.method === "grandchild")
      if (note?.params?.pid) {
        grandchildPid = note.params.pid
        break
      }
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    assert.ok(grandchildPid, "expected grandchild pid notification")
    assert.equal(isPidAlive(grandchildPid), true)

    await client.close()

    const exitDeadline = Date.now() + 2000
    while (Date.now() < exitDeadline && isPidAlive(grandchildPid)) {
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    assert.equal(
      isPidAlive(grandchildPid),
      false,
      `grandchild pid ${grandchildPid} should be terminated after close()`
    )
    if (client.pid) {
      assert.equal(
        isPidAlive(client.pid),
        false,
        `parent pid ${client.pid} should be terminated after close()`
      )
    }
  } finally {
    if (grandchildPid && isPidAlive(grandchildPid)) {
      try {
        process.kill(grandchildPid, "SIGKILL")
      } catch {
        // Ignore already dead.
      }
    }
    await client.close().catch(() => {})
  }
})
