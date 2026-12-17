import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

import {
  CliError,
  DEFAULT_FORK_GH_USER,
  GIT_CREDENTIAL_HELPER_ARGS,
  buildChildEnv,
  buildSpawnSpec,
  buildTokenLookupEnv,
  parseCliArgs,
  resolveToken,
  runWithForkGh,
  validateCommandArgs,
} from "./with-fork-gh.mjs"

const SCRIPT_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "with-fork-gh.mjs"
)

function makeCaptureStream() {
  let text = ""
  return {
    stream: {
      write(chunk) {
        text += String(chunk)
        return true
      },
    },
    read: () => text,
  }
}

test("parseCliArgs accepts default user, --user variants, --, and --help", () => {
  assert.deepEqual(parseCliArgs(["gh", "pr", "list"]), {
    help: false,
    user: DEFAULT_FORK_GH_USER,
    command: "gh",
    commandArgs: ["pr", "list"],
  })

  assert.deepEqual(parseCliArgs(["--user", "alice", "git", "status"]), {
    help: false,
    user: "alice",
    command: "git",
    commandArgs: ["status"],
  })

  assert.deepEqual(parseCliArgs(["--user=alice", "--", "gh", "api", "user"]), {
    help: false,
    user: "alice",
    command: "gh",
    commandArgs: ["api", "user"],
  })

  assert.deepEqual(parseCliArgs(["--help"]), { help: true })
  assert.deepEqual(parseCliArgs(["-h"]), { help: true })
})

test("parseCliArgs rejects non-allowlisted commands, missing args, and bad flags", () => {
  assert.throws(() => parseCliArgs([]), CliError)
  assert.throws(() => parseCliArgs(["--"]), CliError)
  assert.throws(() => parseCliArgs(["gh"]), CliError)
  assert.throws(() => parseCliArgs(["git"]), CliError)
  assert.throws(() => parseCliArgs(["env"]), CliError)
  assert.throws(() => parseCliArgs(["pwsh", "-Command", "ls"]), CliError)
  assert.throws(() => parseCliArgs(["node", "-v"]), CliError)
  assert.throws(() => parseCliArgs(["--unknown", "gh", "api"]), CliError)
  assert.throws(() => parseCliArgs(["--user"]), CliError)
  assert.throws(() => parseCliArgs(["--user="]), CliError)
  assert.throws(
    () => parseCliArgs(["--user", "alice bob", "gh", "api"]),
    CliError
  )
  assert.throws(() => parseCliArgs(["--user", "-bad", "gh", "api"]), CliError)
})

test("validateCommandArgs restricts gh auth subcommands and token flags", () => {
  assert.doesNotThrow(() => validateCommandArgs("gh", ["auth", "status"]))
  assert.doesNotThrow(() => validateCommandArgs("gh", ["auth", "--help"]))
  assert.doesNotThrow(() =>
    validateCommandArgs("gh", ["pr", "create", "--title", "test"])
  )
  assert.doesNotThrow(() => validateCommandArgs("gh", ["api", "user"]))

  for (const blocked of [
    ["auth", "switch", "--user", "alice"],
    ["auth", "token"],
    ["auth", "login"],
    ["auth", "logout"],
    ["auth", "refresh"],
    ["auth", "setup-git"],
    ["auth", "-H", "github.com", "switch"],
    ["auth", "--hostname", "github.com", "token"],
    ["auth", "status", "--show-token"],
    ["auth", "status", "-t"],
    ["auth", "status", "--show-token=true"],
    ["--help", "auth", "switch"],
  ]) {
    assert.throws(
      () => validateCommandArgs("gh", blocked),
      CliError,
      `expected rejection for: gh ${blocked.join(" ")}`
    )
  }
})

test("validateCommandArgs blocks git credential.helper overrides before subcommand", () => {
  assert.doesNotThrow(() =>
    validateCommandArgs("git", ["-C", "../wt", "push", "origin", "branch"])
  )
  assert.doesNotThrow(() =>
    validateCommandArgs("git", ["-c", "core.quotepath=false", "push"])
  )
  assert.doesNotThrow(() =>
    validateCommandArgs("git", ["commit", "-m", "-c credential.helper=manager"])
  )

  for (const blocked of [
    ["-c", "credential.helper=manager", "push"],
    ["-ccredential.helper=", "push"],
    ["-c", "credential.https://github.com.helper=store", "push"],
    ["--config-env=credential.helper=FOO", "push"],
    ["--config-env", "credential.https://github.com.helper=FOO", "push"],
  ]) {
    assert.throws(
      () => validateCommandArgs("git", blocked),
      CliError,
      `expected rejection for: git ${blocked.join(" ")}`
    )
  }
})

test("buildTokenLookupEnv strips GitHub token env vars without mutating input", () => {
  const input = {
    PATH: "/usr/bin",
    GH_TOKEN: "tok-a",
    GITHUB_TOKEN: "tok-b",
    GH_ENTERPRISE_TOKEN: "tok-c",
    GITHUB_ENTERPRISE_TOKEN: "tok-d",
    CUSTOM: "keep",
  }
  const snapshot = { ...input }
  const out = buildTokenLookupEnv(input)

  assert.deepEqual(input, snapshot)
  assert.deepEqual(out, { PATH: "/usr/bin", CUSTOM: "keep" })
})

test("buildChildEnv sets GH_TOKEN and removes GITHUB_TOKEN without mutating input", () => {
  const input = {
    PATH: "/usr/bin",
    GH_TOKEN: "old-token",
    GITHUB_TOKEN: "stale-github-token",
    CUSTOM: "keep",
  }
  const snapshot = { ...input }
  const out = buildChildEnv(input, "fresh-fork-token")

  assert.deepEqual(input, snapshot)
  assert.deepEqual(out, {
    PATH: "/usr/bin",
    CUSTOM: "keep",
    GH_TOKEN: "fresh-fork-token",
  })
})

test("buildSpawnSpec leaves gh args intact and prefixes git credential helper flags", () => {
  assert.deepEqual(buildSpawnSpec("gh", ["pr", "view", "29"]), {
    bin: "gh",
    args: ["pr", "view", "29"],
  })

  assert.deepEqual(buildSpawnSpec("git", ["push", "-u", "origin", "feat"]), {
    bin: "git",
    args: [...GIT_CREDENTIAL_HELPER_ARGS, "push", "-u", "origin", "feat"],
  })
})

test("runWithForkGh resolves token cleanly, injects GH_TOKEN, and propagates exit code", () => {
  const calls = { execFile: [], spawn: [] }
  const stdout = makeCaptureStream()
  const stderr = makeCaptureStream()

  const status = runWithForkGh(["git", "push", "origin", "fork/test"], {
    env: {
      PATH: "/usr/bin",
      GH_TOKEN: "ambient-gh-token",
      GITHUB_TOKEN: "ambient-github-token",
    },
    execFile(bin, args, opts) {
      calls.execFile.push({ bin, args, opts })
      return "secret-dummy-token\n"
    },
    spawn(bin, args, opts) {
      calls.spawn.push({ bin, args, opts })
      return { status: 0, signal: null, error: null }
    },
    stdout: stdout.stream,
    stderr: stderr.stream,
  })

  assert.equal(status, 0)
  assert.equal(calls.execFile.length, 1)
  assert.deepEqual(calls.execFile[0].args, [
    "auth",
    "token",
    "--user",
    "BillZhucn",
  ])
  assert.equal("GH_TOKEN" in calls.execFile[0].opts.env, false)
  assert.equal("GITHUB_TOKEN" in calls.execFile[0].opts.env, false)

  assert.equal(calls.spawn.length, 1)
  assert.equal(calls.spawn[0].bin, "git")
  assert.deepEqual(calls.spawn[0].args, [
    ...GIT_CREDENTIAL_HELPER_ARGS,
    "push",
    "origin",
    "fork/test",
  ])
  assert.equal(calls.spawn[0].opts.shell, undefined)
  assert.equal(calls.spawn[0].opts.env.GH_TOKEN, "secret-dummy-token")
  assert.equal("GITHUB_TOKEN" in calls.spawn[0].opts.env, false)
  assert.equal(stdout.read(), "")
  assert.equal(stderr.read(), "")
})

test("runWithForkGh supports --user override and preserves non-zero exit codes", () => {
  let seenUser = null
  const status = runWithForkGh(["--user", "alice", "gh", "api", "user"], {
    env: { PATH: "/usr/bin" },
    execFile(_bin, args) {
      seenUser = args[3]
      return "alice-dummy-token"
    },
    spawn(bin, args, opts) {
      assert.equal(bin, "gh")
      assert.deepEqual(args, ["api", "user"])
      assert.equal(opts.env.GH_TOKEN, "alice-dummy-token")
      return { status: 7, signal: null, error: null }
    },
  })

  assert.equal(seenUser, "alice")
  assert.equal(status, 7)
})

test("failure paths never leak tokens", () => {
  assert.throws(
    () =>
      resolveToken("BillZhucn", {
        execFile() {
          return "   \n"
        },
      }),
    /empty gh token/i
  )

  const leakedMarker = "do-not-leak-token-value"
  assert.throws(
    () =>
      resolveToken("BillZhucn", {
        execFile() {
          const err = new Error("lookup failed")
          err.stdout = leakedMarker
          err.stderr = "account not logged in"
          throw err
        },
      }),
    (err) => {
      assert.match(err.message, /account not logged in/)
      assert.equal(err.message.includes(leakedMarker), false)
      return true
    }
  )

  const stderr = makeCaptureStream()
  const code = runWithForkGh(["gh", "pr", "list"], {
    env: {},
    execFile() {
      return "tok"
    },
    spawn() {
      return { status: null, signal: null, error: new Error("ENOENT") }
    },
    stderr: stderr.stream,
  })
  assert.equal(code, 1)
  assert.match(stderr.read(), /ENOENT/)
})

test("CLI subprocess smoke tests for --help and rejected commands", () => {
  const helpOut = execFileSync(process.execPath, [SCRIPT_PATH, "--help"], {
    encoding: "utf8",
  })
  assert.match(helpOut, /Usage: node scripts\/with-fork-gh\.mjs/)

  for (const rejected of [
    ["gh", "auth", "switch", "--user", "alice"],
    ["env"],
  ]) {
    assert.throws(
      () =>
        execFileSync(process.execPath, [SCRIPT_PATH, ...rejected], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        }),
      (err) => err.status !== 0
    )
  }
})
