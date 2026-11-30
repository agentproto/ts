import { test } from "node:test"
import assert from "node:assert/strict"
import { findViolations } from "./check-private-names.mjs"

const names = ["acmecorp", "secret[ -]?repo"]
const run = (files, exceptions = []) =>
  findViolations({ files: Object.keys(files), readText: f => files[f], names, exceptions })

test("a clean tree has no violations", () => {
  assert.deepEqual(run({ "a.ts": "export const x = 1\n" }), [])
})

test("matches content case-insensitively with file and line", () => {
  const v = run({ "a.ts": "ok\n// from AcmeCorp prod\n" })
  assert.equal(v.length, 1)
  assert.equal(v[0].file, "a.ts")
  assert.equal(v[0].line, 2)
})

test("matches file paths", () => {
  const v = run({ "docs/acmecorp.md": "clean" })
  assert.equal(v.length, 1)
  assert.equal(v[0].line, 0)
})

test("matches a name written with a separator", () => {
  assert.equal(run({ "a.md": "see Secret Repo" }).length, 1)
})

test("an exception path is skipped, others are not", () => {
  const files = { "a.md": "acmecorp", "b.md": "acmecorp" }
  assert.deepEqual(run(files, ["a.md"]).map(v => v.file), ["b.md"])
})

test("an exception path is skipped even when the path itself matches", () => {
  assert.deepEqual(run({ "docs/acmecorp.md": "clean" }, ["docs/acmecorp.md"]), [])
})

test("the shipped config carries only temporary exceptions outside the billing packages", async () => {
  const { readFileSync } = await import("node:fs")
  const cfg = JSON.parse(readFileSync(new URL("./private-names.json", import.meta.url), "utf8"))
  assert.ok(cfg.names.length > 0)
  assert.ok(Array.isArray(cfg.exceptions))
  for (const path of cfg.exceptions) {
    assert.equal(typeof path, "string", `exception path must be a string: ${path}`)
    assert.ok(!path.startsWith("/") && !path.includes(".."), `exception path must be repo-relative: ${path}`)
    assert.ok(!path.startsWith("packages/wallet/"), `wallet package must stay clean: ${path}`)
  }
})
