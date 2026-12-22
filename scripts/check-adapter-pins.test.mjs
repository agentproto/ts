import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import {
  buildRows,
  classifyDrift,
  collectPackagePins,
  collectPins,
  compareSemver,
  lintAdapterSource,
  parseAdapterSource,
  parsePackageJsonPins,
  pinsFromSources,
  parseRangeFloor,
  splitPackageSpec,
  summarizeRows,
} from "./check-adapter-pins.mjs"

const HERE = dirname(fileURLToPath(import.meta.url))
const FIXTURES = join(HERE, "__fixtures__", "adapter-pins", "adapters")
const PACKAGE_FIXTURES = join(HERE, "__fixtures__", "adapter-pins", "packages")

test("splits scoped and unscoped package specs", () => {
  assert.deepEqual(splitPackageSpec("@scope/name@1.2.3"), { name: "@scope/name", version: "1.2.3" })
  assert.deepEqual(splitPackageSpec("@scope/name"), { name: "@scope/name", version: null })
  assert.deepEqual(splitPackageSpec("name@1.2.3"), { name: "name", version: "1.2.3" })
  assert.deepEqual(splitPackageSpec("name"), { name: "name", version: null })
})

test("reads the lower bound from a version range", () => {
  assert.equal(parseRangeFloor(">=1.4.0 <2"), "1.4.0")
  assert.equal(parseRangeFloor("=1.2.3"), "1.2.3")
  assert.equal(parseRangeFloor("*"), null)
})

test("compares semver including prerelease ordering", () => {
  assert.equal(compareSemver("1.2.3", "1.2.3"), 0)
  assert.equal(compareSemver("1.2.3", "1.2.4"), -1)
  assert.equal(compareSemver("2.0.0", "1.9.9"), 1)
  assert.equal(compareSemver("1.2.3-beta.1", "1.2.3"), -1)
  assert.equal(compareSemver("1.2.3-beta.2", "1.2.3-beta.1"), 1)
  assert.equal(compareSemver("1.2.3-beta.10", "1.2.3-beta.2"), 1)
})

test("classifies drift as none, ahead, patch, minor or major", () => {
  assert.equal(classifyDrift("1.2.3", "1.2.3"), "none")
  assert.equal(classifyDrift("1.2.3", "1.2.4"), "patch")
  assert.equal(classifyDrift("1.2.3", "1.3.0"), "minor")
  assert.equal(classifyDrift("1.2.3", "2.0.0"), "major")
  assert.equal(classifyDrift("2.0.0", "1.9.9"), "ahead")
  assert.equal(classifyDrift("1.2.3-beta.1", "1.2.3"), "patch")
  assert.equal(classifyDrift("1.2.3", null), "unknown")
})

test("summarizes a registry failure as indeterminate rather than fresh", () => {
  const summary = summarizeRows([
    { drift: "none" },
    { drift: "unknown" },
    { drift: "patch" },
    { drift: "ahead" },
  ])
  assert.equal(summary.indeterminate, true)
  assert.equal(summary.fresh, false)
  assert.equal(summary.unknown.length, 1)
  assert.equal(summary.drifted.length, 2)
  assert.equal(summary.current.length, 1)

  const clean = summarizeRows([{ drift: "none" }])
  assert.equal(clean.indeterminate, false)
  assert.equal(clean.fresh, true)
})

test("extracts an exact install/bin_args pin", () => {
  assert.deepEqual(parseAdapterSource(`
    export const exact = defineHarness({
      bin: "npx",
      bin_args: ["-y", "@scope/wrapper@1.2.3"],
      install: [{ method: "npm", package: "@scope/wrapper@1.2.3", global: true }],
      version_check: { cmd: "npm ls -g @scope/wrapper --depth=0", range: "=1.2.3" },
    })
  `), [{ package: "@scope/wrapper", pinned: "1.2.3" }])
})

test("falls back to a version_check range floor when no exact pin exists", () => {
  assert.deepEqual(parseAdapterSource(`
    export const ranged = defineHarness({
      install: [{ method: "npm", package: "ranged-cli", global: true }],
      version_check: { cmd: "npm view ranged-cli version", range: ">=1.4.0 <2" },
    })
  `), [{ package: "ranged-cli", pinned: "1.4.0" }])
})

test("collects fixture adapters and skips non-npm and local-only pins", () => {
  const { pins, skipped } = collectPins(FIXTURES)
  assert.deepEqual(pins, [
    { adapter: "ahead", package: "ahead-cli", pinned: "9.9.9" },
    { adapter: "commented", package: "commented-cli", pinned: "4.5.6" },
    { adapter: "exact", package: "@scope/wrapper", pinned: "1.2.3" },
    { adapter: "final", package: "final-cli", pinned: "5.6.7" },
    { adapter: "inprocess", package: "@agentclientprotocol/sdk", pinned: "0.21.1", source: "package.json", spec: "^0.21.1" },
    { adapter: "inprocess", package: "@mastra/core", pinned: "1.5.0", source: "package.json", spec: "1.5.0" },
    { adapter: "inprocess", package: "@mastra/libsql", pinned: "1.2.3", source: "package.json", spec: "~1.2.3" },
    { adapter: "inprocess", package: "@mastra/memory", pinned: "1.1.0", source: "package.json", spec: "1.1.0" },
    { adapter: "ranged", package: "ranged-cli", pinned: "1.4.0" },
    { adapter: "reordered", package: "reordered-cli", pinned: "3.4.5" },
    { adapter: "robust", package: "robust-cli", pinned: "2.3.4" },
  ])
  assert.deepEqual(skipped, ["local", "non-npm"])
})

test("reports the ACP SDK pin of workspace packages, and nothing else from them", async () => {
  const pins = collectPackagePins(PACKAGE_FIXTURES)
  assert.deepEqual(pins, [
    { adapter: "packages/client", package: "@agentclientprotocol/sdk", pinned: "1.9.0", source: "package.json", spec: "^1.9.0" },
  ])
  const [row] = await buildRows(pins, async () => "2.16.0")
  assert.equal(row.drift, "major")
})

test("the runtime ACP client is covered by the real scan", () => {
  assert.ok(collectPackagePins().some((pin) => pin.adapter === "packages/acp"))
})

test("ignores a commented-out install block", () => {
  const pins = parseAdapterSource(`
    export const commented = defineHarness({
      // install: [{ method: "npm", package: "old-cli@0.1.0" }],
      install: [{ method: "npm", package: "real-cli@4.5.6", global: true }],
      version_check: { cmd: "npm view real-cli version", range: "=4.5.6" },
    })
  `)
  assert.deepEqual(pins, [{ package: "real-cli", pinned: "4.5.6" }])
})

test("buildRows reports ahead and none from injected registry results", async () => {
  const { pins } = collectPins(FIXTURES)
  const latest = {
    "ahead-cli": "1.0.0",
    "commented-cli": "4.5.6",
    "@scope/wrapper": "1.2.3",
    "final-cli": "5.6.7",
    "@agentclientprotocol/sdk": "0.21.1",
    "@mastra/core": "1.5.0",
    "@mastra/libsql": "1.2.3",
    "@mastra/memory": "1.1.0",
    "ranged-cli": "1.4.0",
    "reordered-cli": "3.4.5",
    "robust-cli": "2.3.4",
  }
  const rows = await buildRows(pins, async (pkg) => latest[pkg] ?? null)
  assert.equal(rows.find((row) => row.package === "ahead-cli").drift, "ahead")
  assert.ok(rows.filter((row) => row.package !== "ahead-cli").every((row) => row.drift === "none"))
})

test("reads harness dependency pins from package.json, not peers or unrelated deps", () => {
  const pkg = JSON.stringify({
    dependencies: { "@mastra/core": "1.66.0", mastracode: "0.39.1", "left-pad": "1.3.0", "@agentclientprotocol/sdk": "^0.21.1" },
    devDependencies: { "@mastra/libsql": "~1.22.5", "@mastra/pg": ">=1.0.0", "@mastra/x": "workspace:*" },
    peerDependencies: { "@mastra/core": ">=1.60.0 <2" },
  })
  assert.deepEqual(parsePackageJsonPins(pkg), [
    { package: "@agentclientprotocol/sdk", pinned: "0.21.1", source: "package.json", spec: "^0.21.1" },
    { package: "@mastra/core", pinned: "1.66.0", source: "package.json", spec: "1.66.0" },
    { package: "@mastra/libsql", pinned: "1.22.5", source: "package.json", spec: "~1.22.5" },
    { package: "mastracode", pinned: "0.39.1", source: "package.json", spec: "0.39.1" },
  ])
  assert.deepEqual(parsePackageJsonPins("not json"), [])
})

test("a package.json dependency pin supersedes the version_check floor of the same package", () => {
  const index = 'version_check: { cmd: "npm view @mastra/core version", range: ">=1.60.0 <2" },'
  const pins = pinsFromSources(index, JSON.stringify({ devDependencies: { "@mastra/core": "1.66.0" } }))
  assert.deepEqual(pins, [{ package: "@mastra/core", pinned: "1.66.0", source: "package.json", spec: "1.66.0" }])
  assert.deepEqual(pinsFromSources(index, null), [{ package: "@mastra/core", pinned: "1.60.0" }])
})

test("lint flags an npx spawn with no version pin", () => {
  const issues = lintAdapterSource(`
    bin: "npx",
    bin_args: ["-y", "opencode-ai", "acp"],
    install: [{ method: "npm", package: "opencode-ai@1.2.3", global: true }],
    version_check: { cmd: "opencode --version", range: "=1.2.3" },
  `)
  assert.deepEqual(issues.map((issue) => issue.rule), ["npx-unpinned"])
  assert.match(issues[0].message, /opencode-ai/)
})

test("lint flags an unpinned npm install package of a harness CLI", () => {
  const issues = lintAdapterSource(`
    bin: "gemini",
    install: [{ method: "npm", package: "@google/gemini-cli", global: true }],
    version_check: { cmd: "gemini --version", range: ">=0.1.0" },
  `)
  assert.deepEqual(issues.map((issue) => issue.rule), ["install-unpinned"])
})

test("lint flags a version_check floor below the pinned global CLI", () => {
  const issues = lintAdapterSource(`
    bin: "gemini",
    install: [{ method: "npm", package: "@google/gemini-cli@0.71.1", global: true }],
    version_check: { cmd: "gemini --version", range: ">=0.1.0" },
  `)
  assert.deepEqual(issues.map((issue) => issue.rule), ["floor-below-pin"])
})

test("lint flags an exact guard that disagrees with the spawn pin", () => {
  const issues = lintAdapterSource(`
    bin: "npx",
    bin_args: ["-y", "@agentclientprotocol/codex-acp@2.12.1"],
    install: [{ method: "npm", package: "@agentclientprotocol/codex-acp@2.12.1", global: true }],
    version_check: { cmd: "npm ls -g @agentclientprotocol/codex-acp --depth=0", range: "=2.10.0" },
  `)
  assert.deepEqual(issues.map((issue) => issue.rule), ["guard-desync"])
  assert.match(issues[0].message, /=2\.10\.0.*2\.12\.1/)
})

test("lint flags an install pin that disagrees with the spawn pin", () => {
  const issues = lintAdapterSource(`
    bin: "npx",
    bin_args: ["-y", "pkg@1.1.0"],
    install: [{ method: "npm", package: "pkg@1.0.0", global: true }],
    version_check: { cmd: "npm ls -g pkg", range: ">=1.0.0" },
  `)
  assert.deepEqual(issues.map((issue) => issue.rule), ["install-desync"])
})

test("lint is clean on a consistent pin and on in-process or non-npm adapters", () => {
  const dir = FIXTURES
  for (const name of ["exact", "ahead", "robust", "commented", "inprocess", "local", "non-npm"]) {
    const source = readFileSync(join(dir, name, "src", "index.ts"), "utf8")
    assert.deepEqual(lintAdapterSource(source), [], name)
  }
})
