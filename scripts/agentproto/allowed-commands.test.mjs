import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"

import {
  ALLOWLIST_MODE,
  allowlistPath,
  canonicalPath,
  check,
  derive,
  seed,
} from "./allowed-commands.mjs"

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "allowed-commands.mjs")

const CANONICAL_BODY = JSON.stringify(
  { version: 1, commands: ["git", "test", "["], terminalGate: "all" },
  null,
  2,
) + "\n"

function makeRoot() {
  const root = mkdtempSync(join(tmpdir(), "allowed-commands-test-"))
  writeFileSync(canonicalPath(root), CANONICAL_BODY)
  return root
}

function modeOf(path) {
  return statSync(path).mode & 0o777
}

test("derive writes the local allowlist byte-identical to the canonical, mode 0600", () => {
  const root = makeRoot()
  const result = derive(root)
  assert.equal(result.ok, true)
  const target = allowlistPath(root)
  assert.equal(existsSync(target), true)
  assert.equal(readFileSync(target, "utf8"), CANONICAL_BODY)
  assert.equal(modeOf(target), ALLOWLIST_MODE)
})

test("check passes when the local allowlist matches the canonical", () => {
  const root = makeRoot()
  derive(root)
  const result = check(root)
  assert.equal(result.ok, true)
})

test("check detects a drift in the local allowlist", () => {
  const root = makeRoot()
  derive(root)
  writeFileSync(allowlistPath(root), JSON.stringify({ version: 1, commands: ["git"] }))
  const result = check(root)
  assert.equal(result.ok, false)
  assert.ok(result.reason !== undefined)
})

test("check fails when the local allowlist is missing", () => {
  const root = makeRoot()
  const result = check(root)
  assert.equal(result.ok, false)
  assert.ok(result.missing !== undefined)
})

test("seed writes the canonical into an arbitrary directory", () => {
  const root = makeRoot()
  const dir = mkdtempSync(join(tmpdir(), "allowed-commands-seed-"))
  const result = seed(root, dir)
  assert.equal(result.ok, true)
  const target = join(dir, ".agentproto", "allowed-commands.json")
  assert.equal(existsSync(target), true)
  assert.equal(readFileSync(target, "utf8"), CANONICAL_BODY)
  assert.equal(modeOf(target), ALLOWLIST_MODE)
})

test("seed does not apply when the canonical is absent", () => {
  const root = mkdtempSync(join(tmpdir(), "allowed-commands-nocanon-"))
  const dir = mkdtempSync(join(tmpdir(), "allowed-commands-seed-nodir-"))
  const result = seed(root, dir)
  assert.equal(result.ok, true)
  assert.equal(result.seeded, false)
  assert.equal(existsSync(join(dir, ".agentproto", "allowed-commands.json")), false)
})

test("seed does not widen a more restrictive existing allowlist", () => {
  const root = makeRoot()
  const dir = mkdtempSync(join(tmpdir(), "allowed-commands-seed-narrow-"))
  mkdirSync(join(dir, ".agentproto"), { recursive: true })
  writeFileSync(join(dir, ".agentproto", "allowed-commands.json"), '{"version":1,"commands":["git"]}')
  seed(root, dir)
  assert.equal(readFileSync(join(dir, ".agentproto", "allowed-commands.json"), "utf8"), CANONICAL_BODY)
})

test("the CLI --check and --json agree with the canonical in the real repo", () => {
  // The CLI operates on the real repo root: the canonical and the derived
  // local file must agree there.
  const checkResult = spawnSync(process.execPath, [SCRIPT, "--check"], { encoding: "utf8" })
  assert.equal(checkResult.status, 0, checkResult.stdout + checkResult.stderr)
  const jsonResult = spawnSync(process.execPath, [SCRIPT, "--json"], { encoding: "utf8" })
  assert.equal(jsonResult.status, 0, jsonResult.stdout + jsonResult.stderr)
  assert.equal(JSON.parse(jsonResult.stdout).ok, true)
})
