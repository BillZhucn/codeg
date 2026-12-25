import assert from "node:assert/strict"
import test from "node:test"
import { releaseTarget, verifyRemoteTag } from "./fork-release-target.mjs"

const version = "0.60.0-1"
const tag = `v${version}`
const dispatch = {
  GITHUB_EVENT_NAME: "workflow_dispatch",
  GITHUB_REF_TYPE: "tag",
  GITHUB_REF_NAME: tag,
}

test("manual rehearsal never publishes, including when run against a tag", () => {
  for (const type of ["tag", "branch"]) {
    const env = { ...dispatch, GITHUB_REF_TYPE: type }
    for (const value of ["false", undefined, ""]) {
      assert.deepEqual(
        releaseTarget({ ...env, PUBLISH_RELEASE: value }, version),
        { tag, publish: false }
      )
    }
    assert.equal(
      releaseTarget({ ...env, PUBLISH_RELEASE: "true" }, version).publish,
      true
    )
  }
})

test("only a matching tag push publishes automatically", () => {
  const push = { ...dispatch, GITHUB_EVENT_NAME: "push" }
  assert.equal(releaseTarget(push, version).publish, true)
  assert.equal(
    releaseTarget({ ...push, GITHUB_REF_TYPE: "branch" }, version).publish,
    false
  )
  assert.throws(() => releaseTarget(push, "0.60.0-2"), /differ/)
})

test("require an existing remote tag on the exact build commit, peeling annotated tags", () => {
  const ref = `refs/tags/${tag}`
  const annotated = `object\t${ref}\nold\t${ref}^{}\n`
  verifyRemoteTag(tag, "old", annotated)
  verifyRemoteTag(tag, "old", `old\t${ref}`)
  for (const refs of ["", annotated, `old\t${ref}`, `new\t${ref}0`]) {
    assert.throws(() => verifyRemoteTag(tag, "new", refs), /Refusing/)
  }
  assert.throws(() => verifyRemoteTag(tag, "object", annotated), /Refusing/)
})
