// Guards the CI discovery of script tests: ci.yml runs them by glob, so a
// *.test.mjs under scripts/ or .github/ cannot be left out of a hand-kept list.
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const ci = fs.readFileSync(path.join(root, ".github/workflows/ci.yml"), "utf8")

// The patterns handed to `node --test` by the discovery step.
function ciGlobs() {
  const m = ci.match(/^\s*run: node --test ((?:"[^"]+"\s*)+)$/m)
  return m ? [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]) : []
}

function walk(dir, out = []) {
  for (const e of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
    if (e.name === "node_modules" || e.name === ".git") continue
    const rel = path.posix.join(dir, e.name)
    if (e.isDirectory()) walk(rel, out)
    else if (e.name.endsWith(".test.mjs")) out.push(rel)
  }
  return out
}

describe("ci.yml discovers script tests by glob", () => {
  const globs = ciGlobs()

  it("has a node --test step with scripts/ and .github/ globs", () => {
    assert.ok(globs.includes("scripts/**/*.test.mjs"), `globs: ${globs}`)
    assert.ok(globs.includes(".github/**/*.test.mjs"), `globs: ${globs}`)
  })

  it("every *.test.mjs under scripts/ and .github/ is matched by a ci glob", () => {
    const files = [...walk("scripts"), ...walk(".github")]
    assert.ok(files.length > 0)
    const missed = files.filter((f) => !globs.some((g) => path.posix.matchesGlob(f, g)))
    assert.deepEqual(missed, [])
  })

  it("no discovered file needs another runner (vitest cannot run under node --test)", () => {
    const files = [...walk("scripts"), ...walk(".github")]
    const wrong = files.filter(
      (f) => f !== "scripts/ci-test-discovery.test.mjs" && /^\s*import[^\n]*from ["']vitest["']/m.test(fs.readFileSync(path.join(root, f), "utf8")),
    )
    assert.deepEqual(wrong, [])
  })
})
