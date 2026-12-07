import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { exceptionPath, findViolations } from "./check-private-names.mjs"

const readConfig = () => JSON.parse(readFileSync(new URL("./private-names.json", import.meta.url), "utf8"))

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

test("a dated exception object is skipped like a plain path", () => {
  const files = { "a.md": "acmecorp", "b.md": "acmecorp" }
  const exceptions = [{ path: "a.md", added: "2026-12-07", reason: "real functional datum" }]
  assert.deepEqual(run(files, exceptions).map(v => v.file), ["b.md"])
  assert.equal(exceptionPath(exceptions[0]), "a.md")
  assert.equal(exceptionPath("plain.md"), "plain.md")
})

test("the new access-profile and private-app patterns are guarded", () => {
  const guarded = [
    "anthropic-" + "sub-foo",
    "opencode-" + "ws01",
    "opencode-" + "hodl" + "-ws02",
    "codex-" + "perso",
    "codex-" + "agentik",
    "acme" + "-subs" + "-agentik",
    "meeting" + "-simulator",
    "landing" + "-desk",
    "model" + "bench",
    "model" + "-bench",
  ]
  const res = readConfig().names.map(n => new RegExp(n, "i"))
  for (const sample of guarded) {
    assert.ok(res.some(re => re.test(sample)), `expected a pattern to guard ${sample}`)
  }
})

test("the patterns do not flag neutral replacement names", () => {
  const neutral = ["my-claude-sub", "my-profile", "example-ws01", "example-ws-primary", "slot:opencode-go", "slot:opencode-zen", "benchmark-harness", "benchmark-app"]
  const res = readConfig().names.map(n => new RegExp(n, "i"))
  for (const sample of neutral) {
    assert.ok(!res.some(re => re.test(sample)), `neutral name ${sample} must not be guarded`)
  }
})

test("the shipped config lists existing repo-relative exception paths", async () => {
  const { existsSync } = await import("node:fs")
  const cfg = readConfig()
  assert.ok(cfg.names.length > 0)
  const paths = cfg.exceptions.map(exceptionPath)
  assert.equal(new Set(paths).size, paths.length)
  for (const entry of cfg.exceptions) {
    if (typeof entry === "object") {
      assert.match(entry.added, /^\d{4}-\d{2}-\d{2}$/)
      assert.ok(typeof entry.reason === "string" && entry.reason.trim().length > 0)
    }
  }
  const res = cfg.names.map(n => ({ n, re: new RegExp(n, "i") }))
  for (const path of paths) {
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
