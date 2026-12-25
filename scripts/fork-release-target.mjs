import { execFileSync } from "node:child_process"
import fs from "node:fs"
import { pathToFileURL } from "node:url"

// A dispatch can select a tag as its ref. Only the explicit input authorizes
// publishing in that case. A rehearsal may intentionally reuse an old version.
export function releaseTarget(env, version) {
  const tagged = env.GITHUB_REF_TYPE === "tag"
  const tag = `v${version}`
  if (tagged && env.GITHUB_REF_NAME !== tag) {
    throw new Error("Tag and package version differ")
  }
  const publish =
    (env.GITHUB_EVENT_NAME === "push" && tagged) ||
    (env.GITHUB_EVENT_NAME === "workflow_dispatch" &&
      env.PUBLISH_RELEASE === "true")
  return { tag, publish }
}

export function verifyRemoteTag(tag, sha, refs) {
  const ref = `refs/tags/${tag}`
  const entries = new Map(
    refs
      .trim()
      .split(/\r?\n/)
      .map((line) => {
        const [id, name] = line.split(/\s+/)
        return [name, id]
      })
  )
  const commit = entries.get(`${ref}^{}`) ?? entries.get(ref)
  if (!sha || !entries.has(ref) || commit !== sha) {
    throw new Error(
      `Refusing publication: remote tag ${tag} must point to ${sha}`
    )
  }
}

function git(...args) {
  return execFileSync("git", args, { encoding: "utf8" }).trim()
}

function main(env) {
  const { version } = JSON.parse(fs.readFileSync("package.json", "utf8"))
  const { tag, publish } = releaseTarget(env, version)
  if (env.EXPECTED_TAG && (!publish || env.EXPECTED_TAG !== tag)) {
    throw new Error("Release target changed after build")
  }
  if (publish) {
    if (git("rev-parse", "HEAD") !== env.GITHUB_SHA) {
      throw new Error("Build checkout differs from workflow commit")
    }
    const ref = `refs/tags/${tag}`
    verifyRemoteTag(
      tag,
      env.GITHUB_SHA,
      git("ls-remote", "origin", ref, `${ref}^{}`)
    )
    git(
      "merge-base",
      "--is-ancestor",
      env.GITHUB_SHA,
      "refs/remotes/origin/fork/personal"
    )
  }
  console.log(`tag=${tag} version=${version} publish=${publish}`)
  fs.appendFileSync(
    env.GITHUB_OUTPUT,
    `tag=${tag}\nversion=${version}\npublish=${publish}\n`
  )
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main(process.env)
}
