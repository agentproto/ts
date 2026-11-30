import { test } from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { LEGACY_FILE, UnknownRefError, check, findAdded } from "./check-tool-docs-legacy.mjs"

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "check-tool-docs-legacy.mjs")
const list = (...names) => `export const LEGACY_UNDOCUMENTED_TOOLS = [\n${names.map((n) => `  "${n}",\n`).join("")}]\n`

function repo(t, { base, head }) {
  const root = mkdtempSync(path.join(tmpdir(), "legacy-guard-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const git = (...a) => execFileSync("git", ["-C", root, ...a], { stdio: "ignore" })
  git("init", "-q", "-b", "main")
  git("config", "user.email", "t@example.com")
  git("config", "user.name", "t")
  const file = path.join(root, LEGACY_FILE)
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(path.join(root, "README"), "x")
  if (base !== null) writeFileSync(file, base)
  git("add", "-A")
  git("commit", "-q", "-m", "base")
  if (head !== null) writeFileSync(file, head)
  return root
}

const run = (root) => {
  const cwd = process.cwd()
  process.chdir(root)
  try {
    return check({ base: "main" })
  } finally {
    process.chdir(cwd)
  }
}

test("file absent on both sides -> skip (green)", (t) => {
  assert.equal(run(repo(t, { base: null, head: null })).status, "skip")
})

test("file created by the PR (absent on base) -> skip (green)", (t) => {
  assert.equal(run(repo(t, { base: null, head: list("a", "b") })).status, "skip")
})

test("a line removed -> ok (green)", (t) => {
  assert.equal(run(repo(t, { base: list("a", "b", "c"), head: list("a", "c") })).status, "ok")
})

test("unchanged -> ok", (t) => {
  assert.equal(run(repo(t, { base: list("a", "b"), head: list("a", "b") })).status, "ok")
})

test("a line added -> fail (red)", (t) => {
  const r = run(repo(t, { base: list("a", "c"), head: list("a", "b", "c") }))
  assert.equal(r.status, "fail")
  assert.deepEqual(r.added, ["b"])
})

test("a renamed line counts as added", () => {
  assert.deepEqual(findAdded(list("a", "b"), list("a", "b2")), ["b2"])
})

test("CLI exit codes: 1 on add, 0 otherwise", (t) => {
  const bad = repo(t, { base: list("a"), head: list("a", "b") })
  const ok = repo(t, { base: list("a", "b"), head: list("a") })
  const exec = (cwd) => {
    try {
      execFileSync("node", [SCRIPT, "--base", "main"], { cwd, stdio: "ignore" })
      return 0
    } catch (e) {
      return e.status
    }
  }
  assert.equal(exec(bad), 1)
  assert.equal(exec(ok), 0)
})

test("unknown base ref -> error, not a silent skip", (t) => {
  const root = repo(t, { base: list("a"), head: list("a", "b") })
  const cwd = process.cwd()
  process.chdir(root)
  try {
    assert.throws(() => check({ base: "origin/nope" }), UnknownRefError)
  } finally {
    process.chdir(cwd)
  }
  let status
  try {
    execFileSync("node", [SCRIPT, "--base", "origin/nope"], { cwd: root, stdio: "ignore" })
  } catch (e) {
    status = e.status
  }
  assert.equal(status, 2)
})
