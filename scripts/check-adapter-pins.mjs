#!/usr/bin/env node
/**
 * List every npm package pin declared by the harness adapters and compare it
 * with the latest stable version on the npm registry.
 *
 * A pin is an explicit version on `install[].package`, the npx target in
 * `bin_args`, or a harness dependency (`HARNESS_DEP_RE`) in the adapter's
 * package.json; adapters that only declare a `version_check.range` use that
 * range's lower bound as the pinned version. `lintAdapterSource` lists what
 * keeps a pin from being trusted (unpinned npx spawn, desynced `=` guard...).
 *
 * The ACP SDK is also checked in `packages/`: the client that talks to every
 * ACP harness lives there. Those rows are named `packages/<name>` and are only
 * reported, `bump-adapter-pins.mjs` rewrites `adapters/` alone.
 *
 * Usage:
 *   node scripts/check-adapter-pins.mjs
 *   node scripts/check-adapter-pins.mjs --json
 *   node scripts/check-adapter-pins.mjs --strict
 */

import { execFile } from "node:child_process"
import { existsSync, readFileSync, readdirSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"

const execFileAsync = promisify(execFile)
const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, "..")
const DEFAULT_ADAPTERS_DIR = join(ROOT, "adapters")
const DEFAULT_PACKAGES_DIR = join(ROOT, "packages")

const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/

export function splitPackageSpec(spec) {
  const at = spec.lastIndexOf("@")
  if (at > 0) {
    const version = spec.slice(at + 1)
    if (SEMVER_RE.test(version)) return { name: spec.slice(0, at), version }
  }
  return { name: spec, version: null }
}

export function parseRangeFloor(range) {
  if (!range) return null
  const match = String(range).match(/(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/)
  return match ? match[1] : null
}

function comparePrerelease(left, right) {
  const a = left.split(".")
  const b = right.split(".")
  const length = Math.min(a.length, b.length)
  for (let index = 0; index < length; index++) {
    if (a[index] === b[index]) continue
    const aNumeric = /^\d+$/.test(a[index])
    const bNumeric = /^\d+$/.test(b[index])
    if (aNumeric && bNumeric) return Number(a[index]) < Number(b[index]) ? -1 : 1
    if (aNumeric) return -1
    if (bNumeric) return 1
    return a[index] < b[index] ? -1 : 1
  }
  if (a.length === b.length) return 0
  return a.length < b.length ? -1 : 1
}

export function compareSemver(left, right) {
  const a = SEMVER_RE.exec(left)
  const b = SEMVER_RE.exec(right)
  if (!a || !b) return null
  for (const index of [1, 2, 3]) {
    const delta = Number(a[index]) - Number(b[index])
    if (delta !== 0) return delta < 0 ? -1 : 1
  }
  if (a[4] === b[4]) return 0
  if (!a[4]) return 1
  if (!b[4]) return -1
  return comparePrerelease(a[4], b[4])
}

export function classifyDrift(pinned, latest) {
  if (!pinned || !latest) return "unknown"
  const comparison = compareSemver(pinned, latest)
  if (comparison === null) return "unknown"
  if (comparison === 0) return "none"
  if (comparison > 0) return "ahead"
  const a = SEMVER_RE.exec(pinned)
  const b = SEMVER_RE.exec(latest)
  if (Number(a[1]) !== Number(b[1])) return "major"
  if (Number(a[2]) !== Number(b[2])) return "minor"
  return "patch"
}

function extractBalanced(source, start, open, close) {
  let depth = 0
  let quote = null
  let escaped = false
  for (let i = start; i < source.length; i++) {
    const char = source[i]
    const next = source[i + 1]
    if (quote) {
      if (escaped) escaped = false
      else if (char === "\\") escaped = true
      else if (char === quote) quote = null
      continue
    }
    if (char === "/" && next === "/") {
      const end = source.indexOf("\n", i + 2)
      i = end === -1 ? source.length : end
      continue
    }
    if (char === "/" && next === "*") {
      const end = source.indexOf("*/", i + 2)
      i = end === -1 ? source.length : end + 1
      continue
    }
    if (char === '"' || char === "'" || char === "`") {
      quote = char
      continue
    }
    if (char === open) depth++
    else if (char === close) {
      depth--
      if (depth === 0) return source.slice(start + 1, i)
    }
  }
  return null
}

function maskCommentsAndStrings(source) {
  const chars = source.split("")
  let quote = null
  let escaped = false
  for (let i = 0; i < chars.length; i++) {
    const char = chars[i]
    const next = chars[i + 1]
    if (quote) {
      if (char !== "\n") chars[i] = " "
      if (escaped) escaped = false
      else if (char === "\\") escaped = true
      else if (char === quote) quote = null
      continue
    }
    if (char === "/" && next === "/") {
      const end = source.indexOf("\n", i + 2)
      const stop = end === -1 ? chars.length : end
      for (let j = i; j < stop; j++) chars[j] = " "
      i = stop - 1
      continue
    }
    if (char === "/" && next === "*") {
      const end = source.indexOf("*/", i + 2)
      const stop = end === -1 ? chars.length : end + 2
      for (let j = i; j < stop; j++) if (chars[j] !== "\n") chars[j] = " "
      i = stop - 1
      continue
    }
    if (char === '"' || char === "'" || char === "`") {
      quote = char
      chars[i] = " "
    }
  }
  return chars.join("")
}

function extractAfter(source, key, open, close) {
  const masked = maskCommentsAndStrings(source)
  const match = new RegExp(`\\b${key}\\s*:\\s*\\${open}`).exec(masked)
  if (!match) return null
  const start = match.index + match[0].length - 1
  return extractBalanced(source, start, open, close)
}

function extractObjects(block) {
  if (!block) return []
  const objects = []
  let index = block.indexOf("{")
  while (index !== -1) {
    const body = extractBalanced(block, index, "{", "}")
    if (body === null) break
    objects.push(body)
    const end = index + body.length + 2
    index = block.indexOf("{", end)
  }
  return objects
}

/** The pin-relevant facts of one adapter source, shared by the parser and the lint. */
function readAdapterFacts(source) {
  const bin = source.match(/\bbin:\s*["']([^"']+)["']/)?.[1] ?? null
  const binArgsBlock = extractAfter(source, "bin_args", "[", "]") ?? ""
  const binArgs = [...binArgsBlock.matchAll(/["']([^"']+)["']/g)].map((m) => m[1])

  const installs = []
  for (const object of extractObjects(extractAfter(source, "install", "[", "]"))) {
    const method = object.match(/\bmethod:\s*["']([^"']+)["']/)?.[1]
    if (method !== "npm") continue
    const spec = object.match(/\bpackage:\s*["']([^"']+)["']/)?.[1]
    if (spec) installs.push(splitPackageSpec(spec))
  }

  let npxTarget = null
  if (bin === "npx") {
    const target = binArgs.find((arg) => !arg.startsWith("-"))
    if (target) npxTarget = splitPackageSpec(target)
  }

  const versionCheck = extractAfter(source, "version_check", "{", "}") ?? ""
  const range = versionCheck.match(/\brange:\s*["']([^"']+)["']/)?.[1] ?? null
  const cmdMatch = versionCheck.match(/\bcmd:\s*(?:\[([^\]]*)\]|["']([^"']*)["'])/)
  const cmd = cmdMatch ? (cmdMatch[1] ?? cmdMatch[2] ?? "") : ""
  const npmView = cmd.match(/\bnpm\s+view\s+([^\s"']+)\s+version/)
  const npmLs = cmd.match(/\bnpm\s+ls\s+-g\s+([^\s"']+)/)
  const versionCheckPackage = npmView?.[1] ?? npmLs?.[1] ?? null

  return { bin, npxTarget, installs, range, versionCheckPackage }
}

const isOwnPackage = (name) => name.startsWith("@agentproto/")

export function parseAdapterSource(source) {
  const candidates = new Map()

  function add(name, version, exact = false) {
    if (!name || isOwnPackage(name)) return
    const current = candidates.get(name)
    if (!current) {
      candidates.set(name, { name, version: version ?? null, exact })
      return
    }
    if (!current.exact && exact) {
      current.version = version
      current.exact = true
    } else if (!current.version && version) {
      current.version = version
    }
  }

  const { npxTarget, installs, range, versionCheckPackage } = readAdapterFacts(source)
  for (const { name, version } of installs) add(name, version, Boolean(version))
  if (npxTarget) add(npxTarget.name, npxTarget.version, Boolean(npxTarget.version))

  const rangeFloor = parseRangeFloor(range)
  if (versionCheckPackage) {
    add(splitPackageSpec(versionCheckPackage).name, null, false)
  }

  const names = [...candidates.keys()]
  for (const candidate of candidates.values()) {
    if (candidate.version) continue
    if (versionCheckPackage && candidate.name === versionCheckPackage) {
      candidate.version = rangeFloor
    } else if (!versionCheckPackage && names.length === 1) {
      candidate.version = rangeFloor
    }
  }

  return names
    .sort()
    .map((name) => candidates.get(name))
    .filter((candidate) => candidate.version)
    .map((candidate) => ({ package: candidate.name, pinned: candidate.version }))
}

/**
 * Packages whose version decides which harness actually runs in-process
 * (Mastra, mastracode, the ACP SDK, the Claude Agent SDK). Their pin lives in
 * the adapter's package.json, which `pnpm up -r` never moves when exact.
 */
export const HARNESS_DEP_RE =
  /^(?:@mastra\/[\w.-]+|mastracode|@agentclientprotocol\/[\w.-]+|@anthropic-ai\/claude-agent-sdk)$/
const DEP_SPEC_RE = /^([~^]?)(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/
const DEP_FIELDS = ["dependencies", "devDependencies", "optionalDependencies"]

/**
 * Harness dependency pins of one adapter package.json: an exact version, or a
 * `^`/`~` range read as its floor. Peers are a compatibility claim, not what
 * runs, and are never read. Wider ranges (`>=`, `*`, `workspace:`) are skipped.
 */
export function parsePackageJsonPins(text) {
  let pkg
  try {
    pkg = JSON.parse(text)
  } catch {
    return []
  }
  const pins = new Map()
  for (const field of DEP_FIELDS) {
    for (const [name, spec] of Object.entries(pkg?.[field] ?? {})) {
      if (!HARNESS_DEP_RE.test(name) || pins.has(name)) continue
      const match = DEP_SPEC_RE.exec(String(spec).trim())
      if (!match) continue
      pins.set(name, { package: name, pinned: match[2], source: "package.json", spec: match[0] })
    }
  }
  return [...pins.keys()].sort().map((name) => pins.get(name))
}

/**
 * All pins of one adapter from its index.ts and package.json text. A
 * package.json pin is what really runs, so it supersedes a version_check floor
 * of the same package (mastra-controller declares `>=1.60.0 <2` while it ships
 * an exact @mastra/core).
 */
export function pinsFromSources(indexSource, packageJsonText) {
  const deps = packageJsonText ? parsePackageJsonPins(packageJsonText) : []
  const depNames = new Set(deps.map((pin) => pin.package))
  const fromSource = indexSource
    ? parseAdapterSource(indexSource).filter((pin) => !depNames.has(pin.package))
    : []
  return [...fromSource, ...deps].sort((a, b) => a.package.localeCompare(b.package))
}

/**
 * Consistency rules that make a pin trustworthy. Each issue is a reason the
 * weekly bump could not move (or the smoke could not prove) what really runs.
 *   npx-unpinned     `npx -y <pkg>` with no version: runs whatever is latest.
 *   install-unpinned an npm install package with no version.
 *   install-desync   install pin and npx spawn pin of the same package differ.
 *   guard-desync     an exact `range: "=x"` guard that is not the pin.
 *   floor-below-pin  a global CLI whose `>=` floor is below its install pin.
 */
export function lintAdapterSource(source) {
  const { bin, npxTarget, installs, range } = readAdapterFacts(source)
  const issues = []
  if (npxTarget && !isOwnPackage(npxTarget.name) && !npxTarget.version) {
    issues.push({ rule: "npx-unpinned", message: `npx spawns ${npxTarget.name} with no version pin` })
  }
  for (const install of installs) {
    if (isOwnPackage(install.name)) continue
    if (!install.version) {
      issues.push({ rule: "install-unpinned", message: `npm install ${install.name} has no version pin` })
    } else if (npxTarget?.name === install.name && npxTarget.version && npxTarget.version !== install.version) {
      issues.push({
        rule: "install-desync",
        message: `install pins ${install.name}@${install.version} but npx spawns ${npxTarget.version}`,
      })
    }
  }
  const pinned =
    (npxTarget?.version ? npxTarget.version : null) ??
    installs.find((install) => !isOwnPackage(install.name) && install.version)?.version ??
    null
  const exact = range ? /^\s*=\s*(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\s*$/.exec(range) : null
  if (pinned && exact && exact[1] !== pinned) {
    issues.push({ rule: "guard-desync", message: `version_check.range "=${exact[1]}" does not match the pin ${pinned}` })
  }
  const floor = range ? /^\s*>=\s*(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/.exec(range) : null
  if (bin && bin !== "npx" && bin !== "in-process" && pinned && floor && compareSemver(floor[1], pinned) < 0) {
    issues.push({
      rule: "floor-below-pin",
      message: `version_check.range floor ${floor[1]} is below the install pin ${pinned}`,
    })
  }
  return issues
}

function readIfExists(file) {
  return existsSync(file) ? readFileSync(file, "utf8") : null
}

export function collectPins(adaptersDir = DEFAULT_ADAPTERS_DIR) {
  const pins = []
  const skipped = []
  const issues = []

  for (const entry of readdirSync(adaptersDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const index = readIfExists(join(adaptersDir, entry.name, "src", "index.ts"))
    if (index === null) continue
    const parsed = pinsFromSources(index, readIfExists(join(adaptersDir, entry.name, "package.json")))
    for (const issue of lintAdapterSource(index)) issues.push({ adapter: entry.name, ...issue })
    if (parsed.length === 0) {
      skipped.push(entry.name)
      continue
    }
    for (const pin of parsed) pins.push({ adapter: entry.name, ...pin })
  }

  pins.sort((a, b) => a.adapter.localeCompare(b.adapter) || a.package.localeCompare(b.package))
  skipped.sort()
  issues.sort((a, b) => a.adapter.localeCompare(b.adapter) || a.rule.localeCompare(b.rule))
  return { pins, skipped, issues }
}

const ACP_SDK = "@agentclientprotocol/sdk"

/** ACP SDK pins declared by the workspace packages themselves. */
export function collectPackagePins(packagesDir = DEFAULT_PACKAGES_DIR) {
  const pins = []
  for (const entry of readdirSync(packagesDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const text = readIfExists(join(packagesDir, entry.name, "package.json"))
    if (text === null) continue
    for (const pin of parsePackageJsonPins(text)) {
      if (pin.package === ACP_SDK) pins.push({ adapter: `packages/${entry.name}`, ...pin })
    }
  }
  return pins.sort((a, b) => a.adapter.localeCompare(b.adapter))
}

async function fetchLatestStable(pkg) {
  try {
    const { stdout } = await execFileAsync("npm", ["view", pkg, "version"], {
      encoding: "utf8",
      timeout: 30_000,
    })
    const value = stdout.trim().split(/\s+/).pop() ?? ""
    const match = SEMVER_RE.exec(value)
    if (!match || match[4]) return null
    return value
  } catch {
    return null
  }
}

export async function buildRows(pins, lookupLatest = fetchLatestStable) {
  const cache = new Map()
  const rows = []
  for (const pin of pins) {
    let latest = cache.get(pin.package)
    if (latest === undefined) {
      latest = await lookupLatest(pin.package)
      cache.set(pin.package, latest)
    }
    rows.push({ ...pin, latest, drift: classifyDrift(pin.pinned, latest) })
  }
  return rows
}

export function summarizeRows(rows) {
  const drifted = rows.filter((row) => row.drift !== "none" && row.drift !== "unknown")
  const unknown = rows.filter((row) => row.drift === "unknown")
  const current = rows.filter((row) => row.drift === "none")
  return {
    drifted,
    unknown,
    current,
    indeterminate: unknown.length > 0,
    fresh: drifted.length === 0 && unknown.length === 0,
  }
}

export function renderTable(rows) {
  const headers = ["adapter", "package", "pinned", "latest", "drift"]
  const body = rows.map((row) => [
    row.adapter,
    row.package,
    row.pinned,
    row.latest ?? "unavailable",
    row.drift,
  ])
  const widths = headers.map((header, i) =>
    Math.max(header.length, ...body.map((cells) => cells[i].length)),
  )
  const line = (cells) => cells.map((cell, i) => cell.padEnd(widths[i])).join("  ")
  return [line(headers), line(widths.map((width) => "-".repeat(width))), ...body.map(line)].join("\n")
}

async function main() {
  const args = new Set(process.argv.slice(2))
  const asJson = args.has("--json")
  const strict = args.has("--strict")
  const { pins, skipped, issues } = collectPins()
  const rows = await buildRows([...pins, ...collectPackagePins()])
  const summary = summarizeRows(rows)

  if (asJson) {
    process.stdout.write(`${JSON.stringify({ rows, skipped, issues, summary }, null, 2)}\n`)
  } else {
    console.log(renderTable(rows))
    if (skipped.length > 0) {
      console.log(`\nNo npm pin: ${skipped.join(", ")}`)
    }
    if (issues.length > 0) {
      console.log("\nPin issues:")
      for (const issue of issues) console.log(`  ${issue.adapter}: [${issue.rule}] ${issue.message}`)
    }
  }

  if (strict && (summary.drifted.length > 0 || issues.length > 0)) {
    process.exitCode = 1
  }
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : null
if (invokedPath === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  })
}
