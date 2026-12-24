import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import {
  bumpForkVersion,
  normalizeForkVersion,
  normalizeUpstreamVersion,
  parseArgs,
} from "./bump-fork-version.mjs"

test("normalizeForkVersion accepts Scheme A <X.Y.Z-N> with N >= 1 and no leading zeroes", () => {
  assert.equal(normalizeForkVersion("0.59.0-1"), "0.59.0-1")
  assert.equal(normalizeForkVersion("v0.59.0-2"), "0.59.0-2")
  assert.equal(normalizeForkVersion("0.59.0-10"), "0.59.0-10")
  assert.equal(normalizeForkVersion("1.2.3-4"), "1.2.3-4")
})

test("normalizeForkVersion rejects bare X.Y.Z, 4-segment dots, leading zeroes, +build, and -rc", () => {
  for (const invalid of [
    "0.59.0",
    "v0.59.1",
    "0.59.0.001",
    "0.59.0.1",
    "0.59.0-0",
    "0.59.0-01",
    "0.59.0-001",
    "0.059.0-1",
    "0.59.0+1",
    "0.59.0-rc.1",
    "0.59.0-1-rc.1",
    "",
  ]) {
    assert.throws(
      () => normalizeForkVersion(invalid),
      /expected Scheme A <X\.Y\.Z-N>/,
      `Expected "${invalid}" to be rejected`
    )
  }
})

test("normalizeUpstreamVersion accepts bare SemVer and rejects suffixed or padded versions", () => {
  assert.equal(normalizeUpstreamVersion("0.59.0"), "0.59.0")
  assert.equal(normalizeUpstreamVersion("v0.59.12"), "0.59.12")
  for (const invalid of ["0.59.0-1", "0.59.0-rc.1", "0.59.0.1", "0.059.0"]) {
    assert.throws(
      () => normalizeUpstreamVersion(invalid),
      /expected bare SemVer/
    )
  }
})

test("parseArgs parses Scheme A version and optional --upstream", () => {
  assert.deepEqual(parseArgs(["v0.59.0-1"]), {
    version: "0.59.0-1",
    upstreamVersion: null,
  })
  assert.deepEqual(parseArgs(["0.59.0-2", "--upstream", "v0.59.0"]), {
    version: "0.59.0-2",
    upstreamVersion: "0.59.0",
  })
  assert.deepEqual(parseArgs(["0.59.0-3", "--upstream=0.59.0"]), {
    version: "0.59.0-3",
    upstreamVersion: "0.59.0",
  })
})

test("bumpForkVersion updates workspace manifests, lockfile, and upstream base without touching standalone crate versions", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codeg-bump-version-test-"))
  try {
    fs.mkdirSync(path.join(dir, "src-tauri", "crates", "codeg-core"), {
      recursive: true,
    })
    fs.mkdirSync(path.join(dir, "src-tauri", "apps", "codeg-mobile"), {
      recursive: true,
    })
    fs.mkdirSync(path.join(dir, "src", "lib"), { recursive: true })
    fs.mkdirSync(path.join(dir, "src-tauri", "src", "update"), {
      recursive: true,
    })

    fs.writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify(
        {
          name: "codeg",
          private: true,
          version: "0.56.2",
          upstreamVersion: "0.56.0",
        },
        null,
        2
      ) + "\n",
      "utf8"
    )
    fs.writeFileSync(
      path.join(dir, "src-tauri", "tauri.conf.json"),
      JSON.stringify(
        {
          productName: "codeg",
          version: "0.56.2",
        },
        null,
        2
      ) + "\n",
      "utf8"
    )
    fs.writeFileSync(
      path.join(dir, "src-tauri", "Cargo.toml"),
      [
        "[workspace]",
        'members = [".", "crates/*", "apps/*"]',
        "",
        "[workspace.package]",
        'version = "0.56.2"',
        'edition = "2021"',
        "",
        "[package]",
        'name = "codeg"',
        "version.workspace = true",
        "",
      ].join("\n"),
      "utf8"
    )
    fs.writeFileSync(
      path.join(dir, "src-tauri", "crates", "codeg-core", "Cargo.toml"),
      ["[package]", 'name = "codeg-core"', "version.workspace = true", ""].join(
        "\n"
      ),
      "utf8"
    )
    fs.writeFileSync(
      path.join(dir, "src-tauri", "apps", "codeg-mobile", "Cargo.toml"),
      ["[package]", 'name = "codeg-mobile"', 'version = "2.2.0"', ""].join(
        "\n"
      ),
      "utf8"
    )
    fs.writeFileSync(
      path.join(dir, "src-tauri", "Cargo.lock"),
      [
        "[[package]]",
        'name = "codeg"',
        'version = "0.56.2"',
        "",
        "[[package]]",
        'name = "codeg-core"',
        'version = "0.56.2"',
        "",
        "[[package]]",
        'name = "codeg-mobile"',
        'version = "2.2.0"',
        "",
      ].join("\n"),
      "utf8"
    )
    fs.writeFileSync(
      path.join(dir, "src", "lib", "fork-metadata.ts"),
      'export const FORK_UPSTREAM_BASE_VERSION = "0.56.0"\n',
      "utf8"
    )
    fs.writeFileSync(
      path.join(dir, "src-tauri", "src", "update", "version.rs"),
      'pub const FORK_UPSTREAM_BASE_VERSION: &str = "0.56.0";\n',
      "utf8"
    )

    bumpForkVersion({
      rootDir: dir,
      version: "0.59.0-1",
      upstreamVersion: "0.59.0",
      verify: false,
    })

    const pkg = JSON.parse(
      fs.readFileSync(path.join(dir, "package.json"), "utf8")
    )
    assert.equal(pkg.version, "0.59.0-1")
    assert.equal(pkg.upstreamVersion, "0.59.0")

    const tauri = JSON.parse(
      fs.readFileSync(path.join(dir, "src-tauri", "tauri.conf.json"), "utf8")
    )
    assert.equal(tauri.version, "0.59.0-1")

    const cargoToml = fs.readFileSync(
      path.join(dir, "src-tauri", "Cargo.toml"),
      "utf8"
    )
    assert.match(cargoToml, /version = "0\.59\.0-1"/)

    const cargoLock = fs.readFileSync(
      path.join(dir, "src-tauri", "Cargo.lock"),
      "utf8"
    )
    assert.match(cargoLock, /name = "codeg"\nversion = "0\.59\.0-1"/)
    assert.match(cargoLock, /name = "codeg-core"\nversion = "0\.59\.0-1"/)
    assert.match(cargoLock, /name = "codeg-mobile"\nversion = "2\.2\.0"/)

    assert.match(
      fs.readFileSync(path.join(dir, "src", "lib", "fork-metadata.ts"), "utf8"),
      /FORK_UPSTREAM_BASE_VERSION = "0\.59\.0"/
    )
    assert.match(
      fs.readFileSync(
        path.join(dir, "src-tauri", "src", "update", "version.rs"),
        "utf8"
      ),
      /FORK_UPSTREAM_BASE_VERSION: &str = "0\.59\.0";/
    )
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
