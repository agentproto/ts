// @vitest-environment happy-dom
/** The guard of `vitest.isolate-home.ts` also holds in a simulated page, where `URL` is not Node's. */

import { readFileSync } from "node:fs"
import { userInfo } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { describe, expect, it } from "vitest"

describe("the package's test home, in a page environment", () => {
  it("refuses the developer's own home, named by a path or a file URL", () => {
    // A name nothing creates: reading it is harmless if the guard is missing.
    const probe = join(userInfo().homedir, ".agentproto", "agp-test-guard-probe")
    expect(() => readFileSync(probe)).toThrow("developer's own home")
    expect(() => readFileSync(pathToFileURL(probe))).toThrow("developer's own home")
    const taken = (globalThis as { takeHomeViolations?: () => string[] }).takeHomeViolations
    expect(taken?.()).toEqual([probe, probe])
  })
})
