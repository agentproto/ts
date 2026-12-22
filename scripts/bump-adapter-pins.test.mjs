import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import {
  applyBumps,
  classifyRows,
  renderBody,
  repairExactGuard,
  rewritePackageJson,
  rewriteText,
} from "./bump-adapter-pins.mjs"

function fixtureDir() {
  const dir = mkdtempSync(join(tmpdir(), "bump-pins-"))
  const write = (rel, text) => {
    const file = join(dir, rel)
    mkdirSync(join(file, ".."), { recursive: true })
    writeFileSync(file, text)
  }
  write(
    "alpha/src/index.ts",
    [
      '// run `npx -y @example/alpha-acp@1.2.0`',
      'bin_args: ["-y", "@example/alpha-acp@1.2.0"],',
      'install: [{ method: "npm", package: "@example/alpha-acp@1.2.0" }],',
      'version_check: { cmd: "npm ls -g @example/alpha-acp", range: "=1.2.0" },',
      "// history: 1.2.0 fixed a bug, and 11.2.0 is unrelated @example/alpha-acp@1.2.01",
    ].join("\n"),
  )
  write("alpha/src/__tests__/pin.test.ts", 'expect("@example/alpha-acp@1.2.0")')
  write("alpha/README.md", "npx -y @example/alpha-acp@1.2.0.")
  write("alpha/CHANGELOG.md", "pinned @example/alpha-acp@1.2.0 once")
  write(
    "floor/src/index.ts",
    'bin_args: ["-y", "beta-cli"],\nversion_check: { cmd: "npm view beta-cli version", range: ">=1.0.0" },',
  )
  write("major/src/index.ts", 'bin_args: ["-y", "gamma@1.0.0"],')
  return { dir, write, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

const rows = [
  { adapter: "alpha", package: "@example/alpha-acp", pinned: "1.2.0", latest: "1.4.1", drift: "minor" },
  { adapter: "floor", package: "beta-cli", pinned: "1.0.0", latest: "1.0.3", drift: "patch" },
  { adapter: "major", package: "gamma", pinned: "1.0.0", latest: "2.0.0", drift: "major" },
  { adapter: "same", package: "delta", pinned: "3.0.0", latest: "3.0.0", drift: "none" },
  { adapter: "ahead", package: "eps", pinned: "4.0.0", latest: "3.9.0", drift: "ahead" },
  { adapter: "unk", package: "zeta", pinned: "1.0.0", latest: null, drift: "unknown" },
]

test("classifies minor and patch as candidates and holds majors back", () => {
  const { candidates, heldMajor } = classifyRows(rows)
  assert.deepEqual(candidates.map((r) => r.adapter), ["alpha", "floor"])
  assert.deepEqual(heldMajor.map((r) => r.adapter), ["major"])
})

test("rewrites pkg@version and the exact range guard, nothing else", () => {
  const source = fixtureDir()
  try {
    const { text, count } = rewriteText(
      readFileSync(join(source.dir, "alpha/src/index.ts"), "utf8"),
      "@example/alpha-acp",
      "1.2.0",
      "1.4.1",
    )
    assert.equal(count, 3)
    assert.match(text, /bin_args: \["-y", "@example\/alpha-acp@1\.4\.1"\]/)
    assert.match(text, /range: "=1\.4\.1"/)
    // a longer version that merely starts with the old one is untouched
    assert.match(text, /alpha-acp@1\.2\.01/)
    // prose that only mentions the bare version is untouched
    assert.match(text, /history: 1\.2\.0 fixed/)
  } finally {
    source.cleanup()
  }
})

test("does not match a longer package name that ends with the same name", () => {
  const { text, count } = rewriteText("x other-alpha@1.2.0 and @scope/alpha@1.2.0 and alpha@1.2.0", "alpha", "1.2.0", "1.3.0")
  assert.equal(count, 1)
  assert.equal(text, "x other-alpha@1.2.0 and @scope/alpha@1.2.0 and alpha@1.3.0")
})

test("applyBumps edits src, tests and docs but not CHANGELOG, and reports the rest", () => {
  const source = fixtureDir()
  try {
    const plan = applyBumps(rows, source.dir)
    assert.deepEqual(plan.bumped.map((b) => b.adapter), ["alpha"])
    assert.deepEqual(plan.bumped[0].files.sort(), [
      "alpha/README.md",
      "alpha/src/__tests__/pin.test.ts",
      "alpha/src/index.ts",
    ])
    assert.equal(readFileSync(join(source.dir, "alpha/CHANGELOG.md"), "utf8"), "pinned @example/alpha-acp@1.2.0 once")
    assert.equal(readFileSync(join(source.dir, "alpha/README.md"), "utf8"), "npx -y @example/alpha-acp@1.4.1.")
    assert.equal(plan.floorOnly.length, 1)
    assert.equal(plan.floorOnly[0].adapter, "floor")
    // the floor-only adapter must be left byte-for-byte alone
    assert.match(readFileSync(join(source.dir, "floor/src/index.ts"), "utf8"), /range: ">=1\.0\.0"/)
    assert.deepEqual(plan.heldMajor.map((m) => m.adapter), ["major"])
    assert.match(readFileSync(join(source.dir, "major/src/index.ts"), "utf8"), /gamma@1\.0\.0/)
  } finally {
    source.cleanup()
  }
})

test("dry run reports the plan without writing", () => {
  const source = fixtureDir()
  try {
    const before = readFileSync(join(source.dir, "alpha/src/index.ts"), "utf8")
    const plan = applyBumps(rows, source.dir, { dryRun: true })
    assert.equal(plan.bumped.length, 1)
    assert.equal(readFileSync(join(source.dir, "alpha/src/index.ts"), "utf8"), before)
  } finally {
    source.cleanup()
  }
})

test("a second run is a no-op once the rows are fresh", () => {
  const source = fixtureDir()
  try {
    applyBumps(rows, source.dir)
    const fresh = rows.map((r) => (r.adapter === "alpha" ? { ...r, pinned: "1.4.1", drift: "none" } : r))
    assert.equal(applyBumps(fresh, source.dir).bumped.length, 0)
  } finally {
    source.cleanup()
  }
})

test("a missing adapter directory is reported, not thrown", () => {
  const source = fixtureDir()
  try {
    const plan = applyBumps(
      [{ adapter: "ghost", package: "p", pinned: "1.0.0", latest: "1.0.1", drift: "patch" }],
      source.dir,
    )
    assert.equal(plan.bumped.length, 0)
    assert.equal(plan.floorOnly[0].reason, "adapter directory not found")
  } finally {
    source.cleanup()
  }
})

test("a workspace package row is reported, never bumped", () => {
  const source = fixtureDir()
  try {
    const plan = applyBumps(
      [{ adapter: "packages/acp", package: "p", pinned: "1.0.0", latest: "1.1.0", drift: "minor", source: "package.json" }],
      source.dir,
    )
    assert.equal(plan.bumped.length, 0)
    assert.equal(plan.lockfile, false)
    assert.deepEqual(plan.floorOnly, [])
    const body = renderBody(plan)
    assert.match(body, /### Workspace packages, NOT bumped \(bump by hand\)/)
    assert.match(body, /\| packages\/acp \| `p` \| 1\.0\.0 \| 1\.1\.0 \| minor \|/)
    assert.doesNotMatch(body, /no explicit spawn pin/)
  } finally {
    source.cleanup()
  }
})

test("renderBody names bumped, held-back and floor-only adapters and the credentials", () => {
  const source = fixtureDir()
  try {
    const body = renderBody(applyBumps(rows, source.dir))
    assert.match(body, /\| alpha \| `@example\/alpha-acp` \| 1\.2\.0 \| 1\.4\.1 \| minor \|/)
    assert.match(body, /Major drift, NOT bumped/)
    assert.match(body, /\| major \| `gamma` \| 1\.0\.0 \| 2\.0\.0 \|/)
    assert.match(body, /no explicit spawn pin/)
    assert.match(body, /skipped: no credential/)
    assert.ok(!body.includes(String.fromCharCode(0x2014)), "no em dash")
  } finally {
    source.cleanup()
  }
})

const PKG = `{
  "name": "@agentproto/adapter-x",
  "dependencies": {
    "@mastra/core": "1.66.0",
    "@mastra/libsql": "~1.22.5",
    "@agentclientprotocol/sdk": "^0.21.1"
  },
  "devDependencies": {
    "@mastra/core": "1.66.0"
  },
  "peerDependencies": {
    "@mastra/core": "1.66.0"
  }
}
`

test("rewritePackageJson bumps exact, tilde and caret deps, keeps the operator, never a peer", () => {
  const core = rewritePackageJson(PKG, "@mastra/core", "1.66.0", "1.86.0")
  assert.equal(core.count, 2)
  const parsed = JSON.parse(core.text)
  assert.equal(parsed.dependencies["@mastra/core"], "1.86.0")
  assert.equal(parsed.devDependencies["@mastra/core"], "1.86.0")
  assert.equal(parsed.peerDependencies["@mastra/core"], "1.66.0")
  // formatting outside the rewritten values is untouched
  assert.equal(core.text, PKG.replace(/"1\.66\.0"/, '"1.86.0"').replace(/("devDependencies": \{\n    "@mastra\/core": )"1\.66\.0"/, '$1"1.86.0"'))
  const libsql = rewritePackageJson(PKG, "@mastra/libsql", "1.22.5", "1.32.0")
  assert.equal(JSON.parse(libsql.text).dependencies["@mastra/libsql"], "~1.32.0")
  const sdk = rewritePackageJson(PKG, "@agentclientprotocol/sdk", "0.21.1", "0.21.4")
  assert.equal(JSON.parse(sdk.text).dependencies["@agentclientprotocol/sdk"], "^0.21.4")
  assert.equal(rewritePackageJson(PKG, "@mastra/core", "1.0.0", "1.86.0").count, 0)
})

test("applyBumps rewrites a package.json dependency pin and asks for a lockfile refresh", () => {
  const source = fixtureDir()
  try {
    source.write("inproc/package.json", PKG)
    source.write("inproc/src/index.ts", 'version_check: { cmd: "npm view @mastra/core version", range: ">=1.60.0 <2" },')
    const plan = applyBumps(
      [{ adapter: "inproc", package: "@mastra/core", pinned: "1.66.0", latest: "1.86.0", drift: "minor", source: "package.json" }],
      source.dir,
    )
    assert.deepEqual(plan.bumped.map((b) => [b.adapter, b.files]), [["inproc", ["inproc/package.json"]]])
    assert.equal(plan.lockfile, true)
    assert.equal(JSON.parse(readFileSync(join(source.dir, "inproc/package.json"), "utf8")).dependencies["@mastra/core"], "1.86.0")
    // the compatibility floor in version_check is not a pin and stays put
    assert.match(readFileSync(join(source.dir, "inproc/src/index.ts"), "utf8"), />=1\.60\.0 <2/)
    assert.equal(applyBumps(rows, fixtureDir().dir).lockfile, false)
  } finally {
    source.cleanup()
  }
})

test("rewriteText raises a >= floor that equals the old pin of a global CLI", () => {
  const before = 'install: [{ method: "npm", package: "@google/gemini-cli@0.70.0", global: true }],\nrange: ">=0.70.0",'
  const { text, count } = rewriteText(before, "@google/gemini-cli", "0.70.0", "0.71.1")
  assert.equal(count, 1)
  assert.match(text, /gemini-cli@0\.71\.1/)
  assert.match(text, /range: ">=0\.71\.1"/)
  // a floor that is not the pin (a deliberate compatibility floor) is left alone
  const other = rewriteText('"x@2.0.0"\nrange: ">=1.0.0"', "x", "2.0.0", "2.1.0")
  assert.match(other.text, /range: ">=1\.0\.0"/)
})

test("repairExactGuard resyncs a desynced = guard with the spawn pin", () => {
  const desynced = [
    'bin: "npx",',
    'bin_args: ["-y", "@agentclientprotocol/codex-acp@2.12.1"],',
    'install: [{ method: "npm", package: "@agentclientprotocol/codex-acp@2.12.1", global: true }],',
    'version_check: { cmd: "npm ls -g @agentclientprotocol/codex-acp --depth=0", range: "=2.10.0" },',
  ].join("\n")
  const fixed = repairExactGuard(desynced)
  assert.equal(fixed.from, "2.10.0")
  assert.equal(fixed.to, "2.12.1")
  assert.match(fixed.text, /range: "=2\.12\.1"/)
  assert.equal(repairExactGuard(fixed.text).text, fixed.text)
  assert.equal(repairExactGuard(fixed.text).from, null)
})

test("applyBumps repairs a desynced guard even when no pin drifted", () => {
  const source = fixtureDir()
  try {
    source.write(
      "codex/src/index.ts",
      'bin: "npx",\nbin_args: ["-y", "codex-acp@2.12.1"],\nversion_check: { cmd: "npm ls -g codex-acp", range: "=2.10.0" },',
    )
    const plan = applyBumps([], source.dir)
    assert.deepEqual(plan.repaired, [{ adapter: "codex", from: "=2.10.0", to: "=2.12.1", file: "codex/src/index.ts" }])
    assert.match(readFileSync(join(source.dir, "codex/src/index.ts"), "utf8"), /range: "=2\.12\.1"/)
    assert.match(renderBody(plan), /\| codex \| =2\.10\.0 \| =2\.12\.1 \|/)
  } finally {
    source.cleanup()
  }
})
