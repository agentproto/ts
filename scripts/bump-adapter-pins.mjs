#!/usr/bin/env node
/**
 * Rewrite drifted adapter npm pins from the output of
 * `scripts/check-adapter-pins.mjs --json`.
 *
 * Policy (deterministic, no network, no model):
 *   - minor / patch drift is bumped, major drift is only reported;
 *   - a pin is bumped where it is an explicit spawn pin, that is a
 *     `<package>@<version>` string in the adapter directory (bin_args, install
 *     package, docs, tests) plus the `range: "=<version>"` guard or the
 *     `range: ">=<version>"` floor that equals it;
 *   - a harness dependency pin in the adapter's package.json (rows with
 *     `source: "package.json"`) is rewritten in dependencies/devDependencies/
 *     optionalDependencies, keeping its `^`/`~` operator, never in peers. The
 *     plan then says `lockfile: true` and the workflow refreshes
 *     pnpm-lock.yaml;
 *   - an exact `range: "=x"` guard that disagrees with the adapter's spawn pin
 *     is resynced on every run, drift or not (`repaired`);
 *   - an adapter whose only "pin" is a `version_check.range` floor has nothing
 *     that runs to rewrite: bumping the floor would change nothing at runtime,
 *     so the smoke test could prove nothing. Those are reported as
 *     `floor-only`, never edited (check-adapter-pins lints them);
 *   - a `packages/<name>` row is a dependency of our own code, bumped by hand:
 *     it is reported as `workspace`, never edited.
 *
 * Usage:
 *   node scripts/bump-adapter-pins.mjs --report <check.json>
 *     [--adapters-dir <dir>] [--plan-out <file>] [--body-out <file>] [--dry-run]
 */

import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { parseAdapterSource } from "./check-adapter-pins.mjs"

const HERE = dirname(fileURLToPath(import.meta.url))
const DEFAULT_ADAPTERS_DIR = resolve(HERE, "..", "adapters")
const BUMPABLE = new Set(["minor", "patch"])
const SKIP_DIRS = new Set(["node_modules", "dist", ".turbo", "__fixtures__"])
const SKIP_FILES = new Set(["CHANGELOG.md", "package.json"])
const TEXT_EXT = /\.(ts|tsx|mjs|md)$/

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

/** Split check-adapter-pins rows into rows to try, majors held back, and noise. */
export function classifyRows(rows) {
  const candidates = []
  const heldMajor = []
  for (const row of rows) {
    if (BUMPABLE.has(row.drift)) candidates.push(row)
    else if (row.drift === "major") heldMajor.push(row)
  }
  return { candidates, heldMajor }
}

function listFiles(dir) {
  const out = []
  for (const name of readdirSync(dir).sort()) {
    if (SKIP_DIRS.has(name)) continue
    const full = join(dir, name)
    const stat = statSync(full)
    if (stat.isDirectory()) out.push(...listFiles(full))
    else if (TEXT_EXT.test(name) && !SKIP_FILES.has(name)) out.push(full)
  }
  return out
}

/**
 * Pure text rewrite: `pkg@from` -> `pkg@to`, plus the `range: "=from"` guard
 * or `range: ">=from"` floor that equals the old pin (a floor below the pin is
 * a deliberate compatibility claim and stays).
 */
export function rewriteText(text, pkg, from, to) {
  const spec = new RegExp(`(?<![\\w@./-])${escapeRegExp(pkg)}@${escapeRegExp(from)}(?![\\w-]|\\.\\d)`, "g")
  let count = 0
  let next = text.replace(spec, () => {
    count++
    return `${pkg}@${to}`
  })
  if (count === 0) return { text, count: 0 }
  const range = new RegExp(`(range:\\s*["'])(>?=)${escapeRegExp(from)}(?![\\w.-])`, "g")
  next = next.replace(range, `$1$2${to}`)
  return { text: next, count }
}

const DEP_FIELDS = ["dependencies", "devDependencies", "optionalDependencies"]

/**
 * Rewrite `"pkg": "[^~]from"` to `to` inside the dependency blocks of a
 * package.json, keeping the operator and every other byte. Peers are skipped:
 * they state compatibility, not what runs.
 */
export function rewritePackageJson(text, pkg, from, to) {
  let count = 0
  let out = text
  for (const field of DEP_FIELDS) {
    const head = new RegExp(`"${escapeRegExp(field)}"\\s*:\\s*\\{`).exec(out)
    if (!head) continue
    const start = head.index + head[0].length
    const end = out.indexOf("}", start)
    if (end === -1) continue
    const block = out.slice(start, end)
    const entry = new RegExp(`("${escapeRegExp(pkg)}"\\s*:\\s*")([~^]?)${escapeRegExp(from)}(")`)
    if (!entry.test(block)) continue
    count++
    out = out.slice(0, start) + block.replace(entry, `$1$2${to}$3`) + out.slice(end)
  }
  return { text: out, count }
}

/**
 * Resync an exact `range: "=x"` guard with the adapter's spawn pin (npx target
 * version, else the install pin). Returns `from: null` when there is nothing
 * to repair.
 */
export function repairExactGuard(text) {
  const pins = parseAdapterSource(text)
  const spawn = /\bbin_args:\s*\[[^\]]*?["']((?:@[\w.-]+\/)?[\w.-]+)@(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)["']/.exec(text)
  const pinned = spawn?.[2] ?? (pins.length === 1 ? pins[0].pinned : null)
  const guard = /(range:\s*["'])=(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(["'])/.exec(text)
  if (!pinned || !guard || guard[2] === pinned) return { text, from: null, to: null }
  return {
    text: text.slice(0, guard.index) + `${guard[1]}=${pinned}${guard[3]}` + text.slice(guard.index + guard[0].length),
    from: guard[2],
    to: pinned,
  }
}

/**
 * Apply the bumps under `adaptersDir`. Returns what changed and what was
 * skipped (with a reason), without ever throwing on a missing adapter.
 */
export function applyBumps(rows, adaptersDir = DEFAULT_ADAPTERS_DIR, { dryRun = false } = {}) {
  const { candidates, heldMajor } = classifyRows(rows)
  const bumped = []
  const floorOnly = []
  const workspace = []
  let lockfile = false
  for (const row of candidates) {
    if (row.adapter.startsWith("packages/")) {
      workspace.push({ adapter: row.adapter, package: row.package, from: row.pinned, to: row.latest, drift: row.drift })
      continue
    }
    const dir = join(adaptersDir, row.adapter)
    let files
    try {
      files = listFiles(dir)
    } catch {
      floorOnly.push({ ...row, reason: "adapter directory not found" })
      continue
    }
    const changedFiles = []
    if (row.source === "package.json") {
      const file = join(dir, "package.json")
      if (existsSync(file)) {
        const { text, count } = rewritePackageJson(readFileSync(file, "utf8"), row.package, row.pinned, row.latest)
        if (count > 0) {
          if (!dryRun) writeFileSync(file, text)
          changedFiles.push(file)
          lockfile = true
        }
      }
    }
    for (const file of files) {
      const before = readFileSync(file, "utf8")
      const { text, count } = rewriteText(before, row.package, row.pinned, row.latest)
      if (count === 0) continue
      if (!dryRun) writeFileSync(file, text)
      changedFiles.push(file)
    }
    if (changedFiles.length === 0) {
      floorOnly.push({
        ...row,
        reason: "no explicit spawn pin (version_check range floor only)",
      })
    } else {
      bumped.push({
        adapter: row.adapter,
        package: row.package,
        from: row.pinned,
        to: row.latest,
        drift: row.drift,
        files: changedFiles.map((file) => file.slice(adaptersDir.length + 1)),
      })
    }
  }

  const repaired = []
  let adapters = []
  try {
    adapters = readdirSync(adaptersDir).sort()
  } catch {
    adapters = []
  }
  for (const adapter of adapters) {
    const file = join(adaptersDir, adapter, "src", "index.ts")
    if (!existsSync(file)) continue
    const result = repairExactGuard(readFileSync(file, "utf8"))
    if (!result.from) continue
    if (!dryRun) writeFileSync(file, result.text)
    repaired.push({ adapter, from: `=${result.from}`, to: `=${result.to}`, file: file.slice(adaptersDir.length + 1) })
  }

  return {
    bumped,
    repaired,
    lockfile,
    floorOnly,
    workspace,
    heldMajor: heldMajor.map((row) => ({
      adapter: row.adapter,
      package: row.package,
      from: row.pinned,
      to: row.latest,
    })),
  }
}

export function renderBody(plan, { runUrl = null } = {}) {
  const lines = []
  lines.push("Automated adapter pin update from the weekly `Adapter pin freshness` workflow.")
  lines.push("")
  lines.push("Only minor and patch drift is bumped here. Merging is a human decision: the")
  lines.push("`Harness conformance` check on this PR runs the conformance suite (T0 boot, T1 one")
  lines.push("turn, T2 session) on each bumped harness in a sandbox box running this PR's build;")
  lines.push("its job summary holds the matrix and says which adapters were skipped and why.")
  lines.push("")
  lines.push("### Bumped")
  lines.push("")
  if (plan.bumped.length === 0) {
    lines.push("_none_")
  } else {
    lines.push("| adapter | package | from | to | drift |")
    lines.push("|---|---|---|---|---|")
    for (const item of plan.bumped) {
      lines.push(`| ${item.adapter} | \`${item.package}\` | ${item.from} | ${item.to} | ${item.drift} |`)
    }
  }
  if (plan.repaired?.length > 0) {
    lines.push("")
    lines.push("### Desynced exact guards repaired")
    lines.push("")
    lines.push("| adapter | guard was | guard now |")
    lines.push("|---|---|---|")
    for (const item of plan.repaired) {
      lines.push(`| ${item.adapter} | ${item.from} | ${item.to} |`)
    }
  }
  if (plan.lockfile) {
    lines.push("")
    lines.push("A package.json dependency pin moved, so pnpm-lock.yaml was refreshed with")
    lines.push("`pnpm install --lockfile-only` in the same commit.")
  }
  if (plan.heldMajor.length > 0) {
    lines.push("")
    lines.push("### Major drift, NOT bumped (needs a human migration)")
    lines.push("")
    lines.push("| adapter | package | pinned | latest |")
    lines.push("|---|---|---|---|")
    for (const item of plan.heldMajor) {
      lines.push(`| ${item.adapter} | \`${item.package}\` | ${item.from} | ${item.to} |`)
    }
  }
  if (plan.floorOnly.length > 0) {
    lines.push("")
    lines.push("### Drifted but not bumped (no explicit spawn pin)")
    lines.push("")
    lines.push("| adapter | package | floor | latest | why |")
    lines.push("|---|---|---|---|---|")
    for (const item of plan.floorOnly) {
      lines.push(`| ${item.adapter} | \`${item.package}\` | ${item.pinned} | ${item.latest} | ${item.reason} |`)
    }
  }
  if (plan.workspace.length > 0) {
    lines.push("")
    lines.push("### Workspace packages, NOT bumped (bump by hand)")
    lines.push("")
    lines.push("| package.json | dependency | pinned | latest | drift |")
    lines.push("|---|---|---|---|---|")
    for (const item of plan.workspace) {
      lines.push(`| ${item.adapter} | \`${item.package}\` | ${item.from} | ${item.to} | ${item.drift} |`)
    }
  }
  lines.push("")
  lines.push("### Credentials the conformance job can use")
  lines.push("")
  lines.push("Repo secrets read by `Harness conformance`: `CLAUDE_CODE_OAUTH_TOKEN` (claude-code),")
  lines.push("`E2B_API_KEY` (the sandbox). opencode needs none: it runs on free models listed by the")
  lines.push("pinned opencode. An adapter without its secret or lane is reported as")
  lines.push("`skipped: no credential` in the job summary, which is NOT a pass.")
  if (runUrl) {
    lines.push("")
    lines.push(`Generated by ${runUrl}`)
  }
  lines.push("")
  return lines.join("\n")
}

function parseArgs(argv) {
  const out = { dryRun: false }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === "--dry-run") out.dryRun = true
    else if (arg === "--report") out.report = argv[++i]
    else if (arg === "--adapters-dir") out.adaptersDir = argv[++i]
    else if (arg === "--plan-out") out.planOut = argv[++i]
    else if (arg === "--body-out") out.bodyOut = argv[++i]
    else throw new Error(`unknown argument: ${arg}`)
  }
  if (!out.report) throw new Error("--report <check-adapter-pins.json> is required")
  return out
}

function main() {
  const args = parseArgs(process.argv.slice(2))
  const report = JSON.parse(readFileSync(args.report, "utf8"))
  const plan = applyBumps(report.rows ?? [], args.adaptersDir ?? DEFAULT_ADAPTERS_DIR, {
    dryRun: args.dryRun,
  })
  const runUrl = process.env.GITHUB_RUN_ID
    ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`
    : null
  if (args.planOut) writeFileSync(args.planOut, `${JSON.stringify(plan, null, 2)}\n`)
  if (args.bodyOut) writeFileSync(args.bodyOut, renderBody(plan, { runUrl }))
  process.stdout.write(
    `bumped=${plan.bumped.length} repaired=${plan.repaired.length} lockfile=${plan.lockfile} heldMajor=${plan.heldMajor.length} floorOnly=${plan.floorOnly.length} workspace=${plan.workspace.length}\n`,
  )
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : null
if (invokedPath === fileURLToPath(import.meta.url)) {
  try {
    main()
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
