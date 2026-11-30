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
  const files = { "a.md": "acmecorp", "b.md": "acmecorp", "docs/acmecorp.md": "clean" }
  assert.deepEqual(run(files, ["a.md", "docs/acmecorp.md"]).map(v => v.file), ["b.md"])
})

test("the shipped config lists existing repo-relative exception paths", async () => {
  const { existsSync, readFileSync } = await import("node:fs")
  const cfg = JSON.parse(readFileSync(new URL("./private-names.json", import.meta.url), "utf8"))
  assert.ok(cfg.names.length > 0)
  assert.equal(new Set(cfg.exceptions).size, cfg.exceptions.length)
  const res = cfg.names.map(n => ({ n, re: new RegExp(n, "i") }))
  for (const path of cfg.exceptions) {
    assert.match(path, /^(?!\/)(?!.*(?:^|\/)\.{1,2}(?:\/|$)).+$/)
    assert.ok(existsSync(new URL(`../${path}`, import.meta.url)), `missing exception: ${path}`)
    assert.ok(!path.startsWith("packages/wallet/"), `wallet must remain clean: ${path}`)
    const text = readFileSync(new URL(`../${path}`, import.meta.url), "utf8")
    assert.ok(
      res.some(({ re }) => re.test(path)) || res.some(({ re }) => re.test(text)),
      `stale exemption, no guarded name matches this file anymore: ${path}`,
    )
  }
})
