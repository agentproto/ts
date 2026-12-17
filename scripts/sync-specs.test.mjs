import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const ROOT = resolve(fileURLToPath(new URL(".", import.meta.url)), "..")
const SCRIPT = resolve(ROOT, "scripts/sync-specs.mjs")

/** Build an isolated { source, target, allowlist } fixture triple under a
 *  fresh tmp dir, so these tests never touch this repo's real
 *  specs/resources or specs/spec-drift-allowlist.json. */
function makeFixture(t) {
  const tmp = mkdtempSync(join(tmpdir(), "sync-specs-test-"))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const source = join(tmp, "source")
  const target = join(tmp, "target", "resources")
  const allowlist = join(tmp, "allowlist.json")
  mkdirSync(join(source, "aip-1", "draft"), { recursive: true })
  mkdirSync(join(target, "aip-1", "draft"), { recursive: true })
  return { tmp, source, target, allowlist }
}

function writeSchema(dir, obj) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "FOO.schema.json"), `${JSON.stringify(obj, null, 2)}\n`)
}

function writeAllowlist(path, entries) {
  writeFileSync(path, JSON.stringify({ description: "test fixture", entries }, null, 2))
}

function run(fixtureArgs) {
  const res = spawnSync(process.execPath, [SCRIPT, ...fixtureArgs], { encoding: "utf8" })
  return { status: res.status, stdout: res.stdout, stderr: res.stderr }
}

test("--check passes when target has only allowlisted drift", (t) => {
  const { source, target, allowlist } = makeFixture(t)
  writeSchema(join(source, "aip-1", "draft"), { type: "object", properties: { name: { type: "string" } } })
  writeSchema(join(target, "aip-1", "draft"), {
    type: "object",
    properties: { name: { type: "string" }, extra: { type: "boolean" } },
  })
  writeAllowlist(allowlist, [
    { file: "aip-1/draft/FOO.schema.json", field: "properties.extra", reason: "test-only ts-ahead field" },
  ])
  const res = run(["--source", source, "--target", target, "--allowlist", allowlist, "--check"])
  assert.equal(res.status, 0, res.stdout + res.stderr)
})

test("--check fails on drift the allowlist doesn't cover", (t) => {
  const { source, target, allowlist } = makeFixture(t)
  writeSchema(join(source, "aip-1", "draft"), { type: "object", properties: { name: { type: "string" } } })
  writeSchema(join(target, "aip-1", "draft"), {
    type: "object",
    properties: { name: { type: "string" }, unaccounted: { type: "boolean" } },
  })
  writeAllowlist(allowlist, [])
  const res = run(["--source", source, "--target", target, "--allowlist", allowlist, "--check"])
  assert.equal(res.status, 1)
  assert.match(res.stderr, /drift/)
})

test("--check fails when an allowlisted field was silently dropped", (t) => {
  const { source, target, allowlist } = makeFixture(t)
  writeSchema(join(source, "aip-1", "draft"), { type: "object", properties: { name: { type: "string" } } })
  // target now matches source exactly — the allowlisted field is gone.
  writeSchema(join(target, "aip-1", "draft"), { type: "object", properties: { name: { type: "string" } } })
  writeAllowlist(allowlist, [
    { file: "aip-1/draft/FOO.schema.json", field: "properties.extra", reason: "test-only ts-ahead field" },
  ])
  const res = run(["--source", source, "--target", target, "--allowlist", allowlist, "--check"])
  assert.equal(res.status, 1)
  assert.match(res.stderr, /allowlist integrity failed/)
  assert.match(res.stderr, /missing from the vendored copy/)
})

test("--check without --source degrades to the network-free allowlist-presence check", (t) => {
  const { target, allowlist } = makeFixture(t)
  writeSchema(join(target, "aip-1", "draft"), {
    type: "object",
    properties: { name: { type: "string" }, extra: { type: "boolean" } },
  })
  writeAllowlist(allowlist, [
    { file: "aip-1/draft/FOO.schema.json", field: "properties.extra", reason: "test-only ts-ahead field" },
  ])
  // No --source: this is the shape the CI step runs in (no network, no
  // sibling agentproto/agentproto checkout).
  const res = run(["--target", target, "--allowlist", allowlist, "--check"])
  assert.equal(res.status, 0, res.stdout + res.stderr)
  assert.match(res.stdout, /network-free/)
})

test("a plain sync grafts allowlisted fields onto real upstream changes instead of reverting them", (t) => {
  const { source, target, allowlist } = makeFixture(t)
  writeSchema(join(source, "aip-1", "draft"), {
    type: "object",
    properties: { name: { type: "string" }, newUpstreamField: { type: "string" } },
  })
  writeSchema(join(target, "aip-1", "draft"), {
    type: "object",
    properties: { name: { type: "string" }, extra: { type: "boolean" } },
  })
  writeAllowlist(allowlist, [
    { file: "aip-1/draft/FOO.schema.json", field: "properties.extra", reason: "test-only ts-ahead field" },
  ])
  const res = run(["--source", source, "--target", target, "--allowlist", allowlist])
  assert.equal(res.status, 0, res.stdout + res.stderr)

  const written = JSON.parse(readFileSync(join(target, "aip-1", "draft", "FOO.schema.json"), "utf8"))
  assert.equal(written.properties.extra.type, "boolean", "allowlisted field preserved")
  assert.equal(written.properties.newUpstreamField.type, "string", "real upstream change picked up")

  // And --check is now green against the same source/allowlist.
  const check = run(["--source", source, "--target", target, "--allowlist", allowlist, "--check"])
  assert.equal(check.status, 0, check.stdout + check.stderr)
})

test("--check passes on this repo's real vendored tree and allowlist", () => {
  // Integration check mirroring what CI actually runs (no --source: no
  // network, no sibling agentproto/agentproto checkout in CI).
  const res = run(["--check"])
  assert.equal(res.status, 0, res.stdout + res.stderr)
})

test("a plain sync pins the canonical commit in the lock file", (t) => {
  const { tmp, source, target, allowlist } = makeFixture(t)
  writeSchema(join(source, "aip-1", "draft"), { type: "object" })
  writeAllowlist(allowlist, [])
  const lock = join(tmp, "canonical.lock.json")
  const sha = "0123456789abcdef0123456789abcdef01234567"
  const res = run(["--source", source, "--target", target, "--allowlist", allowlist, "--lock", lock, "--source-sha", sha])
  assert.equal(res.status, 0, res.stdout + res.stderr)
  assert.deepEqual(JSON.parse(readFileSync(lock, "utf8")), { repo: "agentproto/agentproto", sha })
})

test("a sync with no drift still refreshes the lock", (t) => {
  const { tmp, source, target, allowlist } = makeFixture(t)
  writeSchema(join(source, "aip-1", "draft"), { type: "object" })
  writeSchema(join(target, "aip-1", "draft"), { type: "object" })
  writeAllowlist(allowlist, [])
  const lock = join(tmp, "canonical.lock.json")
  const sha = "fedcba9876543210fedcba9876543210fedcba98"
  const res = run(["--source", source, "--target", target, "--allowlist", allowlist, "--lock", lock, "--source-sha", sha])
  assert.equal(res.status, 0, res.stdout + res.stderr)
  assert.equal(JSON.parse(readFileSync(lock, "utf8")).sha, sha)
})

test("--check never writes the lock", (t) => {
  const { tmp, source, target, allowlist } = makeFixture(t)
  writeSchema(join(source, "aip-1", "draft"), { type: "object" })
  writeSchema(join(target, "aip-1", "draft"), { type: "object" })
  writeAllowlist(allowlist, [])
  const lock = join(tmp, "canonical.lock.json")
  const res = run(["--source", source, "--target", target, "--allowlist", allowlist, "--lock", lock, "--source-sha", "0123456789abcdef0123456789abcdef01234567", "--check"])
  assert.equal(res.status, 0, res.stdout + res.stderr)
  assert.equal(existsSync(lock), false)
})

test("without --source-sha, a source outside an agentproto/agentproto checkout does not move the lock", (t) => {
  const { tmp, source, target, allowlist } = makeFixture(t)
  writeSchema(join(source, "aip-1", "draft"), { type: "object" })
  writeAllowlist(allowlist, [])
  const lock = join(tmp, "canonical.lock.json")
  const res = run(["--source", source, "--target", target, "--allowlist", allowlist, "--lock", lock])
  assert.equal(res.status, 0, res.stdout + res.stderr)
  assert.equal(existsSync(lock), false)
  assert.match(res.stderr, /NOT updated/)
})

test("--check fails on a hand-written file that sync-specs does not vendor", (t) => {
  const { source, target, allowlist } = makeFixture(t)
  writeSchema(join(source, "aip-1", "draft"), { type: "object" })
  writeSchema(join(target, "aip-1", "draft"), { type: "object" })
  writeFileSync(join(target, "aip-1", "draft", "NOTES.md"), "# hand-written\n")
  writeAllowlist(allowlist, [])
  const res = run(["--source", source, "--target", target, "--allowlist", allowlist, "--check"])
  assert.equal(res.status, 1)
  assert.match(res.stderr, /not from canonical/)
  assert.match(res.stderr, /NOTES\.md/)
})

test("--check ignores dotfiles like .DS_Store", (t) => {
  const { source, target, allowlist } = makeFixture(t)
  writeSchema(join(source, "aip-1", "draft"), { type: "object" })
  writeSchema(join(target, "aip-1", "draft"), { type: "object" })
  writeFileSync(join(target, "aip-1", ".DS_Store"), "")
  writeAllowlist(allowlist, [])
  const res = run(["--source", source, "--target", target, "--allowlist", allowlist, "--check"])
  assert.equal(res.status, 0, res.stdout + res.stderr)
})

test("--prune-ratified removes an allowlist entry whose vendored value now equals canonical", (t) => {
  const { tmp, source, target, allowlist } = makeFixture(t)
  writeSchema(join(source, "aip-1", "draft"), {
    type: "object",
    properties: { name: { type: "string" }, extra: { type: "boolean" } },
  })
  // Pre-sync vendored copy already matches canonical: the field was ratified.
  writeSchema(join(target, "aip-1", "draft"), {
    type: "object",
    properties: { name: { type: "string" }, extra: { type: "boolean" } },
  })
  writeAllowlist(allowlist, [
    { file: "aip-1/draft/FOO.schema.json", field: "properties.extra", reason: "test-only ts-ahead field" },
  ])
  const lock = join(tmp, "canonical.lock.json")
  const res = run(["--source", source, "--target", target, "--allowlist", allowlist, "--lock", lock, "--source-sha", "0123456789abcdef0123456789abcdef01234567", "--prune-ratified"])
  assert.equal(res.status, 0, res.stdout + res.stderr)
  assert.match(res.stdout, /sync-specs: ratified upstream, allowlist entry removed: aip-1\/draft\/FOO\.schema\.json properties\.extra/)
  const remaining = JSON.parse(readFileSync(allowlist, "utf8"))
  assert.deepEqual(remaining.entries, [])
  assert.ok(readFileSync(allowlist, "utf8").endsWith("\n"), "allowlist keeps its trailing newline")
  const check = run(["--source", source, "--target", target, "--allowlist", allowlist, "--check"])
  assert.equal(check.status, 0, check.stdout + check.stderr)
})

test("--prune-ratified keeps an allowlist entry whose vendored value still differs from canonical", (t) => {
  const { tmp, source, target, allowlist } = makeFixture(t)
  writeSchema(join(source, "aip-1", "draft"), {
    type: "object",
    properties: { name: { type: "string" }, extra: { type: "boolean" } },
  })
  writeSchema(join(target, "aip-1", "draft"), {
    type: "object",
    properties: { name: { type: "string" }, extra: { type: "string" } },
  })
  writeAllowlist(allowlist, [
    { file: "aip-1/draft/FOO.schema.json", field: "properties.extra", reason: "test-only ts-ahead field" },
  ])
  const lock = join(tmp, "canonical.lock.json")
  const res = run(["--source", source, "--target", target, "--allowlist", allowlist, "--lock", lock, "--source-sha", "0123456789abcdef0123456789abcdef01234567", "--prune-ratified"])
  assert.equal(res.status, 0, res.stdout + res.stderr)
  assert.doesNotMatch(res.stdout, /ratified upstream/)
  const remaining = JSON.parse(readFileSync(allowlist, "utf8"))
  assert.equal(remaining.entries.length, 1)
  assert.equal(remaining.entries[0].field, "properties.extra")
})

test("--prune-ratified removes an entry canonical ratified by pointing it at a $defs entry", (t) => {
  const { tmp, source, target, allowlist } = makeFixture(t)
  // Upstream ratified the ts-ahead field by factoring it into a shared
  // definition: the field is now a local $ref, with its own description.
  writeSchema(join(source, "aip-1", "draft"), {
    type: "object",
    properties: { name: { type: "string" }, extra: { $ref: "#/$defs/extra" } },
    $defs: { extra: { type: "string", pattern: "^x$", description: "shared definition" } },
  })
  // Pre-sync vendored copy still carries the inline form.
  writeSchema(join(target, "aip-1", "draft"), {
    type: "object",
    properties: { name: { type: "string" }, extra: { type: "string", pattern: "^x$" } },
  })
  writeAllowlist(allowlist, [
    { file: "aip-1/draft/FOO.schema.json", field: "properties.extra", reason: "test-only ts-ahead field" },
  ])
  const lock = join(tmp, "canonical.lock.json")
  const res = run(["--source", source, "--target", target, "--allowlist", allowlist, "--lock", lock, "--source-sha", "0123456789abcdef0123456789abcdef01234567", "--prune-ratified"])
  assert.equal(res.status, 0, res.stdout + res.stderr)
  assert.match(res.stdout, /ratified upstream, allowlist entry removed: aip-1\/draft\/FOO\.schema\.json properties\.extra/)
  assert.deepEqual(JSON.parse(readFileSync(allowlist, "utf8")).entries, [])

  // The follow-up sync then copies canonical bytes, $ref included.
  const sync = run(["--source", source, "--target", target, "--allowlist", allowlist, "--lock", lock, "--source-sha", "0123456789abcdef0123456789abcdef01234567"])
  assert.equal(sync.status, 0, sync.stdout + sync.stderr)
  const written = JSON.parse(readFileSync(join(target, "aip-1", "draft", "FOO.schema.json"), "utf8"))
  assert.deepEqual(written.properties.extra, { $ref: "#/$defs/extra" })
  const check = run(["--source", source, "--target", target, "--allowlist", allowlist, "--check"])
  assert.equal(check.status, 0, check.stdout + check.stderr)
})

test("--check flags an allowlist entry whose canonical form is a $ref instead of the vendored inline field", (t) => {
  const { source, target, allowlist } = makeFixture(t)
  writeSchema(join(source, "aip-1", "draft"), {
    type: "object",
    properties: { name: { type: "string" }, extra: { $ref: "#/$defs/extra" } },
    $defs: { extra: { type: "string", pattern: "^x$" } },
  })
  writeSchema(join(target, "aip-1", "draft"), {
    type: "object",
    properties: { name: { type: "string" }, extra: { type: "string", pattern: "^x$" } },
  })
  writeAllowlist(allowlist, [
    { file: "aip-1/draft/FOO.schema.json", field: "properties.extra", reason: "stale: ratified upstream" },
  ])
  const res = run(["--source", source, "--target", target, "--allowlist", allowlist, "--check"])
  assert.equal(res.status, 1)
  assert.match(res.stderr, /now matches canonical — either ratified upstream \(remove this allowlist entry\)/)
})

test("--prune-ratified keeps a missing-field entry so --check still fails", (t) => {
  const { tmp, source, target, allowlist } = makeFixture(t)
  writeSchema(join(source, "aip-1", "draft"), {
    type: "object",
    properties: { name: { type: "string" }, extra: { type: "boolean" } },
  })
  // Vendored copy LACKS the allowlisted field: the silent-overwrite case.
  writeSchema(join(target, "aip-1", "draft"), {
    type: "object",
    properties: { name: { type: "string" } },
  })
  writeAllowlist(allowlist, [
    { file: "aip-1/draft/FOO.schema.json", field: "properties.extra", reason: "test-only ts-ahead field" },
  ])
  const lock = join(tmp, "canonical.lock.json")
  const res = run(["--source", source, "--target", target, "--allowlist", allowlist, "--lock", lock, "--source-sha", "0123456789abcdef0123456789abcdef01234567", "--prune-ratified"])
  assert.equal(res.status, 0, res.stdout + res.stderr)
  assert.doesNotMatch(res.stdout, /ratified upstream/)
  const remaining = JSON.parse(readFileSync(allowlist, "utf8"))
  assert.equal(remaining.entries.length, 1)
  const check = run(["--source", source, "--target", target, "--allowlist", allowlist, "--check"])
  assert.equal(check.status, 1)
  assert.match(check.stderr, /missing from the vendored copy/)
})

test("--prune-ratified does not strip properties whose names match annotation keywords", (t) => {
  const { tmp, source, target, allowlist } = makeFixture(t)
  // Canonical ratified the field through $defs, but these nested properties
  // happen to be named like annotation keywords and still differ in the
  // vendored inline copy. They are property names, never annotations.
  writeSchema(join(source, "aip-1", "draft"), {
    type: "object",
    properties: { name: { type: "string" }, extra: { $ref: "#/$defs/extra" } },
    $defs: {
      extra: {
        type: "object",
        properties: {
          description: { type: "number" },
          title: { type: "integer" },
          default: { type: "boolean" },
        },
      },
    },
  })
  writeSchema(join(target, "aip-1", "draft"), {
    type: "object",
    properties: {
      name: { type: "string" },
      extra: {
        type: "object",
        properties: {
          description: { type: "string" },
          title: { type: "integer" },
          default: { type: "boolean" },
        },
      },
    },
  })
  writeAllowlist(allowlist, [
    { file: "aip-1/draft/FOO.schema.json", field: "properties.extra", reason: "test-only ts-ahead field" },
  ])
  const lock = join(tmp, "canonical.lock.json")
  const res = run(["--source", source, "--target", target, "--allowlist", allowlist, "--lock", lock, "--source-sha", "0123456789abcdef0123456789abcdef01234567", "--prune-ratified"])
  assert.equal(res.status, 0, res.stdout + res.stderr)
  assert.doesNotMatch(res.stdout, /ratified upstream/)
  const remaining = JSON.parse(readFileSync(allowlist, "utf8"))
  assert.equal(remaining.entries.length, 1)
  assert.equal(remaining.entries[0].field, "properties.extra")

  // Still known drift: --check does not claim it matches canonical.
  const check = run(["--source", source, "--target", target, "--allowlist", allowlist, "--check"])
  assert.equal(check.status, 0, check.stdout + check.stderr)
  assert.doesNotMatch(check.stderr, /now matches canonical/)

  // Without the allowlist entry the difference is reported as real drift.
  writeAllowlist(allowlist, [])
  const unallowlisted = run(["--source", source, "--target", target, "--allowlist", allowlist, "--check"])
  assert.equal(unallowlisted.status, 1)
  assert.match(unallowlisted.stderr, /drift/)
})

test("--prune-ratified keeps an annotation-only difference nested outside the $ref boundary", (t) => {
  const { tmp, source, target, allowlist } = makeFixture(t)
  writeSchema(join(source, "aip-1", "draft"), {
    type: "object",
    properties: { name: { type: "string" }, extra: { $ref: "#/$defs/extra" } },
    $defs: {
      extra: {
        type: "object",
        properties: { name: { type: "string", description: "canonical only" } },
      },
    },
  })
  writeSchema(join(target, "aip-1", "draft"), {
    type: "object",
    properties: {
      name: { type: "string" },
      extra: { type: "object", properties: { name: { type: "string" } } },
    },
  })
  writeAllowlist(allowlist, [
    { file: "aip-1/draft/FOO.schema.json", field: "properties.extra", reason: "test-only ts-ahead field" },
  ])
  const lock = join(tmp, "canonical.lock.json")
  const res = run(["--source", source, "--target", target, "--allowlist", allowlist, "--lock", lock, "--source-sha", "0123456789abcdef0123456789abcdef01234567", "--prune-ratified"])
  assert.equal(res.status, 0, res.stdout + res.stderr)
  assert.doesNotMatch(res.stdout, /ratified upstream/)
  assert.equal(JSON.parse(readFileSync(allowlist, "utf8")).entries.length, 1)
})
