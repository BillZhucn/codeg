import { execFileSync, spawnSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

export const DEFAULT_FORK_GH_USER = "BillZhucn"
export const ALLOWED_COMMANDS = new Set(["gh", "git"])
export const GIT_CREDENTIAL_HELPER_ARGS = [
  "-c",
  "credential.helper=",
  "-c",
  "credential.helper=!gh auth git-credential",
]

const STRIPPED_LOOKUP_ENV_KEYS = new Set([
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "GH_ENTERPRISE_TOKEN",
  "GITHUB_ENTERPRISE_TOKEN",
])

const GIT_VALUE_FLAGS = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--super-prefix",
  "--config-env",
  "--exec-path",
])

const GH_AUTH_VALUE_FLAGS = new Set(["-H", "--hostname"])

export class CliError extends Error {
  constructor(message) {
    super(message)
    this.name = "CliError"
  }
}

export function formatUsage() {
  return [
    "Usage: node scripts/with-fork-gh.mjs [--user <login>] [--] <gh|git> <args...>",
    "",
    "Run a single `gh` or `git` command with process-scoped GH_TOKEN isolation",
    "so global `gh auth` active-account state is never mutated.",
    "",
    "Options:",
    `  --user <login>  GitHub CLI account login (default: ${DEFAULT_FORK_GH_USER})`,
    "  -h, --help      Show this help message",
  ].join("\n")
}

function validateUserLogin(user) {
  if (!user || /\s/.test(user) || user.startsWith("-")) {
    throw new CliError(`Invalid --user value: ${JSON.stringify(user)}`)
  }
  return user
}

export function parseCliArgs(argv) {
  let user = DEFAULT_FORK_GH_USER
  let i = 0

  while (i < argv.length) {
    const arg = argv[i]
    if (arg === "-h" || arg === "--help") {
      return { help: true }
    }
    if (arg === "--") {
      i += 1
      break
    }
    if (arg === "--user") {
      if (i + 1 >= argv.length) {
        throw new CliError("Missing value after --user")
      }
      user = validateUserLogin(argv[i + 1])
      i += 2
      continue
    }
    if (arg.startsWith("--user=")) {
      user = validateUserLogin(arg.slice("--user=".length))
      i += 1
      continue
    }
    if (arg.startsWith("-")) {
      throw new CliError(`Unknown wrapper option: ${arg}\n${formatUsage()}`)
    }
    break
  }

  if (i >= argv.length) {
    throw new CliError(`Missing command.\n${formatUsage()}`)
  }

  const command = argv[i]
  if (!ALLOWED_COMMANDS.has(command)) {
    throw new CliError(
      `Unsupported command '${command}'. Only 'gh' and 'git' are allowed.`
    )
  }

  const commandArgs = argv.slice(i + 1)
  if (commandArgs.length === 0) {
    throw new CliError(`Missing arguments for '${command}'.\n${formatUsage()}`)
  }

  return { help: false, user, command, commandArgs }
}

function extractConfigKey(spec) {
  const eqIdx = spec.indexOf("=")
  const rawKey = eqIdx >= 0 ? spec.slice(0, eqIdx) : spec
  return rawKey.trim().toLowerCase()
}

function isForbiddenGitConfigKey(key) {
  return (
    key === "credential.helper" ||
    (key.startsWith("credential.") && key.endsWith(".helper"))
  )
}

function validateGhArgs(commandArgs) {
  let subcommandIndex = -1
  for (let i = 0; i < commandArgs.length; i += 1) {
    const arg = commandArgs[i]
    if (arg === "--") {
      if (i + 1 < commandArgs.length) {
        subcommandIndex = i + 1
      }
      break
    }
    if (!arg.startsWith("-")) {
      subcommandIndex = i
      break
    }
  }

  if (subcommandIndex < 0 || commandArgs[subcommandIndex] !== "auth") {
    return
  }

  for (const arg of commandArgs) {
    if (
      arg === "-t" ||
      arg === "--show-token" ||
      arg.startsWith("--show-token=")
    ) {
      throw new CliError(
        "Refusing to run `gh auth` with token-printing flags (-t / --show-token)."
      )
    }
  }

  let subAction = null
  for (let i = subcommandIndex + 1; i < commandArgs.length; i += 1) {
    const arg = commandArgs[i]
    if (arg === "--") {
      if (i + 1 < commandArgs.length) {
        subAction = commandArgs[i + 1]
      }
      break
    }
    if (GH_AUTH_VALUE_FLAGS.has(arg)) {
      i += 1
      continue
    }
    if (arg.startsWith("-")) {
      continue
    }
    subAction = arg
    break
  }

  if (subAction !== null && subAction !== "status") {
    throw new CliError(
      `Refusing to run \`gh auth ${subAction}\`: mutating global gh auth state or printing tokens is forbidden. Only \`gh auth status\` (without token flags) is allowed.`
    )
  }
}

function validateGitArgs(commandArgs) {
  for (let i = 0; i < commandArgs.length; i += 1) {
    const arg = commandArgs[i]
    if (arg === "--") {
      break
    }
    if (!arg.startsWith("-") || arg === "-") {
      break
    }

    let configSpec = null
    if (arg === "-c" || arg === "--config-env") {
      if (i + 1 < commandArgs.length) {
        configSpec = commandArgs[i + 1]
      }
    } else if (arg.startsWith("-c") && arg.length > 2) {
      configSpec = arg.slice(2)
    } else if (arg.startsWith("--config-env=")) {
      configSpec = arg.slice("--config-env=".length)
    }

    if (configSpec !== null) {
      const key = extractConfigKey(configSpec)
      if (isForbiddenGitConfigKey(key)) {
        throw new CliError(
          `Refusing to override '${key}' via git config flags; credential helper isolation must remain intact.`
        )
      }
    }

    if (GIT_VALUE_FLAGS.has(arg)) {
      i += 1
    }
  }
}

export function validateCommandArgs(command, commandArgs) {
  if (command === "gh") {
    validateGhArgs(commandArgs)
    return
  }
  if (command === "git") {
    validateGitArgs(commandArgs)
  }
}

export function buildTokenLookupEnv(baseEnv = process.env) {
  const env = {}
  for (const [key, value] of Object.entries(baseEnv)) {
    if (!STRIPPED_LOOKUP_ENV_KEYS.has(key.toUpperCase())) {
      env[key] = value
    }
  }
  return env
}

export function buildChildEnv(baseEnv = process.env, token) {
  const env = {}
  for (const [key, value] of Object.entries(baseEnv)) {
    const upper = key.toUpperCase()
    if (upper === "GITHUB_TOKEN" || upper === "GH_TOKEN") {
      continue
    }
    env[key] = value
  }
  env.GH_TOKEN = token
  return env
}

export function buildSpawnSpec(command, commandArgs) {
  if (command === "gh") {
    return { bin: "gh", args: [...commandArgs] }
  }
  if (command === "git") {
    return {
      bin: "git",
      args: [...GIT_CREDENTIAL_HELPER_ARGS, ...commandArgs],
    }
  }
  throw new CliError(`Unsupported command '${command}'.`)
}

export function resolveToken(
  user,
  { env = process.env, execFile = execFileSync } = {}
) {
  let raw
  try {
    raw = execFile("gh", ["auth", "token", "--user", user], {
      env: buildTokenLookupEnv(env),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    })
  } catch (err) {
    const detail =
      typeof err?.stderr === "string" && err.stderr.trim()
        ? err.stderr.trim()
        : err instanceof Error
          ? err.message
          : String(err)
    throw new Error(`Failed to resolve gh token for '${user}': ${detail}`)
  }

  const token = typeof raw === "string" ? raw.trim() : ""
  if (!token) {
    throw new Error(`Received empty gh token for '${user}'.`)
  }
  return token
}

export function runWithForkGh(argv, deps = {}) {
  const {
    env = process.env,
    execFile = execFileSync,
    spawn = spawnSync,
    stdout = process.stdout,
    stderr = process.stderr,
  } = deps

  const parsed = parseCliArgs(argv)
  if (parsed.help) {
    stdout.write(`${formatUsage()}\n`)
    return 0
  }

  validateCommandArgs(parsed.command, parsed.commandArgs)
  const token = resolveToken(parsed.user, { env, execFile })
  const { bin, args } = buildSpawnSpec(parsed.command, parsed.commandArgs)
  const childEnv = buildChildEnv(env, token)

  const result = spawn(bin, args, {
    stdio: "inherit",
    env: childEnv,
  })

  if (result.error) {
    const detail =
      result.error instanceof Error
        ? result.error.message
        : String(result.error)
    stderr.write(`Failed to execute '${bin}': ${detail}\n`)
    return 1
  }

  if (result.signal) {
    stderr.write(`Command '${bin}' terminated by signal ${result.signal}.\n`)
    return 1
  }

  return typeof result.status === "number" ? result.status : 1
}

function isMainModule() {
  if (!process.argv[1]) return false
  try {
    return (
      fs.realpathSync(fileURLToPath(import.meta.url)) ===
      fs.realpathSync(path.resolve(process.argv[1]))
    )
  } catch {
    return import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
  }
}

if (isMainModule()) {
  try {
    process.exitCode = runWithForkGh(process.argv.slice(2))
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    process.stderr.write(`${msg}\n`)
    process.exitCode = err instanceof CliError ? 2 : 1
  }
}
