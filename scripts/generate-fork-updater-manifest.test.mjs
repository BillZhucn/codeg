import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

import {
  buildUpdaterManifest,
  parseSignedVersionFromTauriSig,
} from "./generate-fork-updater-manifest.mjs"

const SCRIPT_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "generate-fork-updater-manifest.mjs"
)

function makeTauriSig(versionComment = "version:0.54.6") {
  const fields = ["timestamp:1765670000", "file:codeg_0.54.6_x64-setup.exe"]
  if (versionComment) fields.push(versionComment)
  const text = [
    "untrusted comment: signature from tauri secret key",
    "RWSFakeSignaturePayloadLine==",
    `trusted comment: ${fields.join("\t")}`,
    "FakeGlobalSignatureLine==",
  ].join("\n")
  return Buffer.from(`${text}\n`, "utf8").toString("base64")
}

test("parseSignedVersionFromTauriSig extracts version from trusted comment", () => {
  assert.equal(
    parseSignedVersionFromTauriSig(makeTauriSig("version:0.54.6")),
    "0.54.6"
  )
  assert.equal(
    parseSignedVersionFromTauriSig(makeTauriSig("version:v0.54.6")),
    "0.54.6"
  )
  assert.throws(
    () => parseSignedVersionFromTauriSig(makeTauriSig("")),
    /missing the signed version/
  )
})

test("buildUpdaterManifest emits both Windows x64 platform keys and Chinese notes", () => {
  const sig = makeTauriSig("version:0.54.6")
  const manifest = buildUpdaterManifest({
    version: "v0.54.6",
    tag: "v0.54.6",
    repo: "BillZhucn/codeg",
    installerFilename: "codeg_0.54.6_x64-setup.exe",
    signatureB64: `  ${sig}\n`,
    notes: "### ✨ 新增功能\n- 支持客户端内一键更新\n",
    pubDate: "2026-12-14T00:00:00Z",
  })

  assert.equal(manifest.version, "0.54.6")
  assert.equal(manifest.notes, "### ✨ 新增功能\n- 支持客户端内一键更新")
  assert.equal(manifest.pub_date, "2026-12-14T00:00:00Z")

  const expectedUrl =
    "https://github.com/BillZhucn/codeg/releases/download/v0.54.6/codeg_0.54.6_x64-setup.exe"
  assert.deepEqual(manifest.platforms["windows-x86_64"], {
    signature: sig,
    url: expectedUrl,
  })
  assert.deepEqual(manifest.platforms["windows-x86_64-nsis"], {
    signature: sig,
    url: expectedUrl,
  })
})

test("buildUpdaterManifest supports Scheme A <X.Y.Z-N> versions and tags", () => {
  const sig = makeTauriSig("version:0.59.0-1")
  const manifest = buildUpdaterManifest({
    version: "0.59.0-1",
    tag: "v0.59.0-1",
    repo: "BillZhucn/codeg",
    installerFilename: "codeg_0.59.0-1_x64-setup.exe",
    signatureB64: sig,
    notes: "### ✨ 新增功能\n- 同步上游 v0.59.0\n",
    pubDate: "2026-12-24T00:00:00Z",
  })

  assert.equal(manifest.version, "0.59.0-1")
  const expectedUrl =
    "https://github.com/BillZhucn/codeg/releases/download/v0.59.0-1/codeg_0.59.0-1_x64-setup.exe"
  assert.equal(manifest.platforms["windows-x86_64"].url, expectedUrl)
  assert.equal(manifest.platforms["windows-x86_64-nsis"].url, expectedUrl)
})

test("buildUpdaterManifest rejects mismatched signature version", () => {
  const sig = makeTauriSig("version:0.54.5")
  assert.throws(
    () =>
      buildUpdaterManifest({
        version: "0.54.6",
        tag: "v0.54.6",
        repo: "BillZhucn/codeg",
        installerFilename: "codeg_0.54.6_x64-setup.exe",
        signatureB64: sig,
      }),
    /does not match release version/
  )
})

test("CLI writes UTF-8 latest.json without BOM", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codeg-manifest-test-"))
  try {
    const installerPath = path.join(dir, "codeg_0.54.6_x64-setup.exe")
    const sigPath = `${installerPath}.sig`
    const notesPath = path.join(dir, "release-notes.md")
    const outPath = path.join(dir, "out", "latest.json")

    fs.writeFileSync(installerPath, "dummy")
    fs.writeFileSync(sigPath, makeTauriSig("version:0.54.6"), "utf8")
    fs.writeFileSync(
      notesPath,
      "### 更新说明\n- 修复 Claude 状态卡过期\n",
      "utf8"
    )

    execFileSync(process.execPath, [
      SCRIPT_PATH,
      "--version",
      "0.54.6",
      "--tag",
      "v0.54.6",
      "--repo",
      "BillZhucn/codeg",
      "--installer",
      installerPath,
      "--signature",
      sigPath,
      "--notes",
      notesPath,
      "--pub-date",
      "2026-12-14T00:00:00Z",
      "--out",
      outPath,
    ])

    const rawBytes = fs.readFileSync(outPath)
    assert.equal(
      rawBytes[0] === 0xef && rawBytes[1] === 0xbb && rawBytes[2] === 0xbf,
      false
    )
    const parsed = JSON.parse(rawBytes.toString("utf8"))
    assert.equal(parsed.version, "0.54.6")
    assert.equal(parsed.notes, "### 更新说明\n- 修复 Claude 状态卡过期")
    assert.equal(
      parsed.platforms["windows-x86_64-nsis"].url,
      "https://github.com/BillZhucn/codeg/releases/download/v0.54.6/codeg_0.54.6_x64-setup.exe"
    )
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
