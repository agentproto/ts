import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { pendingRelease } from "../../scripts/pending-release.mjs"

describe("pendingRelease", () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "pending-release-"))
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))
  const add = (file: string, frontmatter: string) => writeFileSync(join(dir, file), `---\n${frontmatter}\n---\n\n"@acme/cli": major\n`)
  const next = (version = "2.0.0") => pendingRelease({ dir, name: "@acme/cli", version })

  it("takes the highest bump declared for the package", () => {
    add("a.md", `"@acme/cli": patch`)
    expect(next("2.0.3")).toBe("2.0.4")
    add("b.md", `"@acme/other": major\n'@acme/cli': minor`)
    expect(next("2.0.3")).toBe("2.1.0")
    add("c.md", `"@acme/cli": major`)
    expect(next("2.0.3")).toBe("3.0.0")
  })

  it("is undefined when nothing is pending for it: a published build uses its own version", () => {
    expect(next()).toBeUndefined()
    add("a.md", `"@acme/other": minor`)
    add("README.md", `"@acme/cli": major`)
    expect(next()).toBeUndefined()
    expect(pendingRelease({ dir: join(dir, "none"), name: "@acme/cli", version: "2.0.0" })).toBeUndefined()
  })
})
