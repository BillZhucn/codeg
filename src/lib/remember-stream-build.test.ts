import { expect, it } from "vitest"
import { rememberStreamBuild } from "./remember-stream-build"

it.each([1, 5, 8, 9, 10])(
  "retains useful work for %i active streams without growing the index",
  (streams) => {
    const index = new Map<string, number>()
    let reused = 0
    for (let frame = 0; frame <= 20; frame++) {
      for (let id = 0; id < streams; id++) {
        const key = String(id)
        if (index.has(key)) {
          expect(index.get(key)).toBe(frame - 1)
          reused++
        }
        rememberStreamBuild(index, key, frame)
        expect(index.size).toBeLessThanOrEqual(8)
      }
    }
    if (streams <= 8) expect(reused).toBe(20 * streams)
    else expect(reused).toBeGreaterThan(0)
    for (let id = 0; id < 32; id++) rememberStreamBuild(index, "fresh-" + id, 0)
    expect([...index.keys()].every((key) => key.startsWith("fresh-"))).toBe(
      true
    )
  }
)
