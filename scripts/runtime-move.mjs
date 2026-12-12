#!/usr/bin/env node
// Move files of a package's src/ into sub-folders: `git mv` plus a rewrite of
// every path that pointed at them. Built for packages/runtime (one folder per
// domain), works for any package with a src/ directory.
//
// What it rewrites (module references are read with the TypeScript parser and
// resolved with the compiler's module resolution, not with a regex):
//   - relative specifiers in import / export / import() / typeof import(),
//     anywhere in the repo (src, tests, the package's scripts, other packages'
//     deep imports such as "../../../runtime/src/x.js");
//   - vi.mock / vi.doMock / vi.unmock / vi.doUnmock / vi.importActual /
//     vi.importMock specifiers, and new URL("./x", import.meta.url);
//   - string literals "src/<old>" in the package's own config and scripts
//     (tsup.config.ts entry values; keys are left alone so dist names and the
//     package "exports" do not move);
//   - "<package>/src/<old>" path mentions in the repo's code and config files
//     (scripts/*.mjs, scripts/private-names.json, workflows, ...), and in
//     Markdown too with --docs (CHANGELOG.md never);
//   - the paths of scripts/runtime-cycles-baseline.json.
// Each specifier keeps its style: ".js" stays ".js", extensionless stays
// extensionless, a directory import stays a directory import.
//
// Safety: before touching anything it checks that every vi.mock-family
// specifier of the package resolves to an existing file, and after the move
// that every one still does and that no relative reference broke. It never
// writes a shim at the old path.
//
// Usage:
//   node scripts/runtime-move.mjs --spec scripts/runtime-moves/d1-sandbox.json --dry-run
//   node scripts/runtime-move.mjs --spec <spec.json>               apply on the working tree
//   node scripts/runtime-move.mjs --spec <spec.json> --from origin/main --branch <name> [--commit "<msg>"]
//       regenerate the move from a fresh ref: needs a clean tree, fetches,
//       switches to <name> reset at <ref>, applies, optionally commits.
//       An existing <name> is reset only with --force (regenerating a PR branch).
//   node scripts/runtime-move.mjs --package packages/runtime --move a.ts=dir/a.ts [--move ...]
//
// Spec file:
//   { "package": "packages/runtime",
//     "moves": [
//       { "from": "x.ts", "to": "dir/x.ts" },                         one file
//       { "from": "old-dir/", "to": "dir/sub/" },                     a folder, layout kept
//       { "glob": "sandbox-*.ts", "to": "sandbox/", "stripPrefix": "sandbox-" }
//     ] }
//   Paths are relative to <package>/src. A glob matches tracked files of one
//   directory (no "/" after the last "*"), so regenerating from a newer main
//   picks up files added since the spec was written.

import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { isCodeFile, moduleRefs, resolveRelative, resolveUrl } from "./lib/ts-module-refs.mjs"

const toPosix = p => p.split(path.sep).join("/")
const escapeRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

// A folder with one of these names sends every PR touching it to a human
// (merge.alwaysEscalateGlobs); a domain folder must not trip it.
const FORBIDDEN_DIRS = new Set(["auth", "security"])
const TEXT_EXT_RE = /\.(?:[cm]?[jt]sx?|json|ya?ml|sh)$/
const DOC_EXT_RE = /\.mdx?$/

function git(repo, args, opts = {}) {
  return execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...opts })
}

export function trackedFiles(repo) {
  return git(repo, ["ls-files", "-z"]).split("\0").filter(Boolean)
}

function globToRe(glob) {
  return new RegExp(`^${glob.split("*").map(escapeRe).join("[^/]*")}$`)
}

/**
 * Expand a spec into file moves.
 * @returns {Array<{from:string,to:string}>} repo-relative posix paths
 */
export function expandSpec(spec, tracked) {
  const pkg = spec.package.replace(/\/$/, "")
  const src = `${pkg}/src/`
  const inSrc = tracked.filter(f => f.startsWith(src)).map(f => f.slice(src.length))
  const moves = []
  for (const m of spec.moves) {
    if (m.glob) {
      const dir = path.posix.dirname(m.glob) === "." ? "" : `${path.posix.dirname(m.glob)}/`
      const re = globToRe(path.posix.basename(m.glob))
      const hits = inSrc.filter(f => f.startsWith(dir) && !f.slice(dir.length).includes("/") && re.test(f.slice(dir.length)))
      if (hits.length === 0) throw new Error(`glob ${m.glob} matches no tracked file`)
      for (const f of hits) {
        let base = f.slice(dir.length)
        if (m.stripPrefix && base.startsWith(m.stripPrefix)) base = base.slice(m.stripPrefix.length)
        moves.push({ from: f, to: path.posix.join(m.to, base) })
      }
    } else if (m.from.endsWith("/")) {
      const hits = inSrc.filter(f => f.startsWith(m.from))
      if (hits.length === 0) throw new Error(`folder ${m.from} has no tracked file`)
      for (const f of hits) moves.push({ from: f, to: path.posix.join(m.to, f.slice(m.from.length)) })
    } else {
      if (!inSrc.includes(m.from)) throw new Error(`${m.from} is not a tracked file of ${src}`)
      moves.push({ from: m.from, to: m.to })
    }
  }
  const out = moves.map(m => ({ from: src + m.from, to: src + path.posix.normalize(m.to) }))
  const seenFrom = new Set()
  const seenTo = new Set()
  const trackedSet = new Set(tracked)
  for (const m of out) {
    if (seenFrom.has(m.from)) throw new Error(`${m.from} is moved twice`)
    if (seenTo.has(m.to)) throw new Error(`two files move to ${m.to}`)
    if (!m.to.startsWith(src)) throw new Error(`${m.to} leaves ${src}`)
    const segs = m.to.slice(src.length).split("/").slice(0, -1)
    const bad = segs.find(s => FORBIDDEN_DIRS.has(s))
    if (bad) throw new Error(`${m.to}: a folder named "${bad}/" escalates every PR to a human review, pick another name`)
    seenFrom.add(m.from)
    seenTo.add(m.to)
  }
  for (const m of out) if (trackedSet.has(m.to) && !seenFrom.has(m.to)) throw new Error(`${m.to} already exists`)
  return out.filter(m => m.from !== m.to)
}

const JS_EXT = { ".ts": ".js", ".tsx": ".js", ".mts": ".mjs", ".cts": ".cjs" }
const extOf = p => (p.endsWith(".d.ts") ? ".d.ts" : path.posix.extname(p))
const stripExt = p => p.slice(0, p.length - extOf(p).length)
const swapToJs = p => (JS_EXT[extOf(p)] ? stripExt(p) + JS_EXT[extOf(p)] : p)

function relSpec(fromFile, to) {
  let r = toPosix(path.relative(path.dirname(fromFile), to))
  if (r === "") r = "."
  if (!r.startsWith(".")) r = `./${r}`
  return r
}

function normSpec(s) {
  const trailing = s.endsWith("/") && s.length > 1
  let n = path.posix.normalize(s)
  if (n.endsWith("/")) n = n.slice(0, -1)
  if (!n.startsWith(".")) n = `./${n}`
  return { n, trailing }
}

/** New specifier, same style as the old one. Throws when the style is unknown. */
export function respec(spec, importer, target, importerNew, targetNew) {
  const { n, trailing } = normSpec(spec)
  const oldRel = relSpec(importer, target)
  const newRel = relSpec(importerNew, targetNew)
  if (n === oldRel) return newRel
  if (n === swapToJs(oldRel)) return swapToJs(newRel)
  if (n === stripExt(oldRel)) return stripExt(newRel)
  if (/^index\.[cm]?[jt]sx?$/.test(path.posix.basename(oldRel))) {
    const oldDir = relSpec(importer, path.dirname(target))
    const newDir = relSpec(importerNew, path.dirname(targetNew))
    if (n === oldDir) return trailing ? `${newDir}/` : newDir
  }
  throw new Error(`cannot tell the style of "${spec}" (resolves to ${oldRel})`)
}

function refTarget(abs, r) {
  if (!r.specifier.startsWith(".")) return undefined
  return r.kind === "url" ? resolveUrl(abs, r.specifier) : resolveRelative(abs, r.specifier)
}

/**
 * Relative references of `files` (repo-relative) that do not resolve.
 * @returns {{ unresolved: string[], mocks: number, unresolvedMocks: string[] }}
 */
export function verifyRefs(repo, files) {
  const unresolved = []
  const unresolvedMocks = []
  let mocks = 0
  for (const rel of files) {
    const abs = path.join(repo, rel)
    if (!fs.existsSync(abs)) continue
    for (const r of moduleRefs(abs, fs.readFileSync(abs, "utf8"))) {
      if (!r.specifier.startsWith(".")) continue
      const ok = refTarget(abs, r) !== undefined
      if (r.kind === "mock") {
        mocks++
        if (!ok) unresolvedMocks.push(`${rel}: vi.${r.method}("${r.specifier}")`)
      }
      if (!ok) unresolved.push(`${rel}: "${r.specifier}"`)
    }
  }
  return { unresolved, mocks, unresolvedMocks }
}

function applyEdits(text, edits) {
  let out = text
  for (const e of [...edits].sort((a, b) => b.start - a.start)) out = out.slice(0, e.start) + e.replacement + out.slice(e.end)
  return out
}

/** Folders whose every tracked file moves to one folder with the same layout. */
function folderMoves(moves, tracked) {
  const byFrom = new Map(moves.map(m => [m.from, m.to]))
  const dirs = new Map()
  for (const m of moves) {
    for (let d = path.posix.dirname(m.from); d.includes("/src/") || d.endsWith("/src"); d = path.posix.dirname(d)) {
      if (d.endsWith("/src")) break
      const rest = m.from.slice(d.length)
      if (!m.to.endsWith(rest)) break
      const to = m.to.slice(0, m.to.length - rest.length)
      if (!dirs.has(d)) dirs.set(d, new Set())
      dirs.get(d).add(to)
    }
  }
  const out = []
  for (const [d, tos] of dirs) {
    if (tos.size !== 1) continue
    const inside = tracked.filter(f => f.startsWith(`${d}/`))
    const to = [...tos][0]
    if (inside.every(f => byFrom.get(f) === to + f.slice(d.length))) out.push({ from: d, to })
  }
  // Longest first so a nested folder wins over its parent.
  return out.sort((a, b) => b.from.length - a.from.length)
}

/** Rewrite "<pkg>/src/<old>" mentions and "src/<old>" literals in text. */
function rewriteMentions(text, moves, folders, pkg, { packageLocal }) {
  let out = text
  let count = 0
  const sub = (re, rep) => {
    out = out.replace(re, (...a) => {
      count++
      return typeof rep === "function" ? rep(...a) : rep
    })
  }
  const end = "(?![\\w-]|\\.[A-Za-z])"
  for (const m of moves) {
    const pairs = [[m.from, m.to]]
    if (swapToJs(m.from) !== m.from) pairs.push([swapToJs(m.from), swapToJs(m.to)])
    for (const [from, to] of pairs) {
      sub(new RegExp(`${escapeRe(from)}${end}`, "g"), to)
      if (packageLocal) {
        const localFrom = from.slice(pkg.length + 1)
        const localTo = to.slice(pkg.length + 1)
        sub(new RegExp(`(["'\`])(\\./)?${escapeRe(localFrom)}\\1`, "g"), (_, q, dot) => `${q}${dot ?? ""}${localTo}${q}`)
      }
    }
  }
  for (const f of folders) sub(new RegExp(`${escapeRe(f.from)}(?=/|[^\\w.-]|$)`, "gm"), f.to)
  return { text: out, count }
}

/** Remap the paths of the cycle baseline (relative to <pkg>/src). */
function rewriteCycleBaseline(text, moves, pkg) {
  const src = `${pkg}/src/`
  const map = new Map(moves.map(m => [m.from.slice(src.length), m.to.slice(src.length)]))
  const b = JSON.parse(text)
  const f = p => map.get(p) ?? p
  const before = JSON.stringify(b)
  b.valueComponents = b.valueComponents.map(c => c.map(f).sort())
  b.valueCycleEdges = b.valueCycleEdges
    .map(e => e.split(" -> ").map(f).join(" -> "))
    .sort()
  const after = JSON.stringify(b)
  return { text: `${JSON.stringify(b, null, 2)}\n`, changed: before !== after }
}

const CYCLE_BASELINE = "scripts/runtime-cycles-baseline.json"

/**
 * Compute every change without writing.
 * @returns {{ writes: Map<string,string>, specEdits: number, mockEdits: number, mentionEdits: number, problems: string[] }}
 *   writes: repo-relative path (after the move) -> new content
 */
export function planRewrite(repo, moves, tracked, { docs = false } = {}) {
  const pkg = moves[0].from.slice(0, moves[0].from.indexOf("/src/"))
  const moveMap = new Map(moves.map(m => [path.join(repo, m.from), path.join(repo, m.to)]))
  const movedRel = new Map(moves.map(m => [m.from, m.to]))
  const folders = folderMoves(moves, tracked)
  // A file needs parsing when it moves or names a moved file or folder.
  // Inside a folder that moves whole, the folder name is the token: outside
  // references to it must spell it, inside files are parsed anyway.
  const tokens = new Set()
  for (const f of folders) tokens.add(path.posix.basename(f.from))
  for (const m of moves) {
    if (folders.some(f => m.from.startsWith(`${f.from}/`))) continue
    tokens.add(path.posix.basename(stripExt(m.from)))
    if (/^index\.[cm]?[jt]sx?$/.test(path.posix.basename(m.from))) tokens.add(path.posix.basename(path.posix.dirname(m.from)))
  }
  const tokenList = [...tokens]
  const writes = new Map()
  const problems = []
  let specEdits = 0
  let mockEdits = 0
  let mentionEdits = 0
  for (const rel of tracked) {
    const isMoved = movedRel.has(rel)
    const code = isCodeFile(rel)
    const isDoc = DOC_EXT_RE.test(rel)
    const textual = TEXT_EXT_RE.test(rel) || (docs && isDoc && path.posix.basename(rel) !== "CHANGELOG.md")
    if (!code && !textual && !isMoved) continue
    if (rel.startsWith(".changeset/")) continue
    const abs = path.join(repo, rel)
    if (!fs.existsSync(abs)) continue
    const original = fs.readFileSync(abs, "utf8")
    if (!isMoved && !tokenList.some(t => original.includes(t))) continue
    let text = original
    if (code) {
      const edits = []
      const importerNew = moveMap.get(abs) ?? abs
      for (const r of moduleRefs(abs, original)) {
        if (!r.specifier.startsWith(".")) continue
        const target = refTarget(abs, r)
        if (!target) continue // unresolved before the move: verifyRefs reports it
        const targetNew = moveMap.get(target) ?? target
        if (importerNew === abs && targetNew === target) continue
        try {
          const replacement = r.kind === "url" ? relSpec(importerNew, targetNew) : respec(r.specifier, abs, target, importerNew, targetNew)
          if (replacement !== r.specifier) {
            edits.push({ start: r.start, end: r.end, replacement })
            if (r.kind === "mock") mockEdits++
            else specEdits++
          }
        } catch (err) {
          problems.push(`${rel}: ${err.message}`)
        }
      }
      text = applyEdits(text, edits)
    }
    if (rel === CYCLE_BASELINE) {
      const r = rewriteCycleBaseline(text, moves, pkg)
      if (r.changed) mentionEdits++
      text = r.text
    } else if (textual || code) {
      const r = rewriteMentions(text, moves, folders, pkg, { packageLocal: rel.startsWith(`${pkg}/`) && !rel.startsWith(`${pkg}/src/`) })
      mentionEdits += r.count
      text = r.text
    }
    if (text !== original || isMoved) writes.set(movedRel.get(rel) ?? rel, text)
  }
  return { writes, specEdits, mockEdits, mentionEdits, problems, pkg }
}

/** Mentions of old basenames left in the package after the move (warnings). */
function staleMentions(repo, moves, pkg, trackedAfter) {
  const liveBases = new Set(trackedAfter.map(f => path.posix.basename(f)))
  const gone = []
  for (const m of moves) {
    const base = path.posix.basename(m.from)
    if (!liveBases.has(base)) gone.push(base, path.posix.basename(swapToJs(m.from)))
  }
  if (gone.length === 0) return []
  const re = new RegExp(`(?<![\\w-])(${[...new Set(gone)].map(escapeRe).join("|")})(?![\\w-])`)
  const out = []
  for (const rel of trackedAfter) {
    if (!rel.startsWith(`${pkg}/`) || !isCodeFile(rel)) continue
    const text = fs.readFileSync(path.join(repo, rel), "utf8")
    const lines = text.split("\n")
    lines.forEach((line, i) => {
      const hit = re.exec(line)
      if (hit) out.push(`${rel}:${i + 1}: ${hit[1]}`)
    })
  }
  return out
}

export function runMove(repo, moves, { dryRun = false, docs = false, log = console.log } = {}) {
  if (moves.length === 0) throw new Error("nothing to move")
  const tracked = trackedFiles(repo)
  const pkg = moves[0].from.slice(0, moves[0].from.indexOf("/src/"))
  const pkgFiles = tracked.filter(f => f.startsWith(`${pkg}/`) && isCodeFile(f))
  const before = verifyRefs(repo, pkgFiles)
  if (before.unresolvedMocks.length > 0) {
    throw new Error(`vi.mock specifiers that do not resolve before the move:\n  ${before.unresolvedMocks.join("\n  ")}`)
  }
  const plan = planRewrite(repo, moves, tracked, { docs })
  if (plan.problems.length > 0) throw new Error(`cannot rewrite:\n  ${plan.problems.join("\n  ")}`)
  const movedTo = new Set(moves.map(m => m.to))
  const pure = moves.filter(m => plan.writes.get(m.to) === fs.readFileSync(path.join(repo, m.from), "utf8")).length
  const otherFiles = [...plan.writes.keys()].filter(f => !movedTo.has(f))
  const summary = {
    moved: moves.length,
    pureRenames: pure,
    movedWithEdits: moves.length - pure,
    otherFilesEdited: otherFiles.length,
    specifierEdits: plan.specEdits,
    mockEdits: plan.mockEdits,
    mentionEdits: plan.mentionEdits,
    mocksCheckedBefore: before.mocks,
  }
  if (dryRun) {
    for (const m of moves) log(`  ${m.from} -> ${m.to}`)
    for (const f of otherFiles) log(`  edit ${f}`)
    return { ...summary, dryRun: true }
  }
  for (const m of moves) {
    fs.mkdirSync(path.dirname(path.join(repo, m.to)), { recursive: true })
    git(repo, ["mv", "--", m.from, m.to])
  }
  for (const [rel, text] of plan.writes) {
    const abs = path.join(repo, rel)
    if (fs.readFileSync(abs, "utf8") !== text) fs.writeFileSync(abs, text)
  }
  const trackedAfter = trackedFiles(repo)
  const moveOf = new Map(moves.map(m => [m.from, m.to]))
  const pkgAfter = trackedAfter.filter(f => f.startsWith(`${pkg}/`) && isCodeFile(f))
  const after = verifyRefs(repo, [...new Set([...pkgAfter, ...otherFiles.filter(isCodeFile)])])
  // References already broken before the move are not this move's doing.
  const preBroken = new Set(
    before.unresolved.map(u => {
      const [file, spec] = u.split(": ")
      return `${moveOf.get(file) ?? file}: ${spec}`
    }),
  )
  const broken = after.unresolved.filter(u => !preBroken.has(u))
  const warnings = staleMentions(repo, moves, pkg, trackedAfter)
  const result = { ...summary, mocksCheckedAfter: after.mocks, broken, unresolvedMocksAfter: after.unresolvedMocks, warnings }
  if (broken.length > 0 || after.unresolvedMocks.length > 0) {
    const err = new Error(
      `references broken by the move:\n  ${[...after.unresolvedMocks, ...broken].join("\n  ")}\n(the tree is left as is; \`git reset --hard\` to undo)`,
    )
    err.result = result
    throw err
  }
  return result
}

function parseArgs(argv) {
  const a = { moves: [] }
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i]
    const v = () => {
      const val = argv[++i]
      if (val === undefined || val.startsWith("--")) throw new Error(`${k} needs a value`)
      return val
    }
    if (k === "--spec") a.spec = v()
    else if (k === "--package") a.package = v()
    else if (k === "--move") a.moves.push(v())
    else if (k === "--dry-run") a.dryRun = true
    else if (k === "--docs") a.docs = true
    else if (k === "--from") a.from = v()
    else if (k === "--branch") a.branch = v()
    else if (k === "--commit") a.commit = v()
    else if (k === "--json") a.json = true
    else if (k === "--force") a.force = true
    else throw new Error(`unknown argument ${k}`)
  }
  return a
}

function main(argv) {
  const repo = git(process.cwd(), ["rev-parse", "--show-toplevel"]).trim()
  const args = parseArgs(argv)
  if (args.commit && !args.from) throw new Error("--commit needs --from (a clean tree regenerated from a ref)")
  const spec = args.spec
    ? JSON.parse(fs.readFileSync(path.resolve(args.spec), "utf8"))
    : {
        package: args.package ?? "packages/runtime",
        moves: args.moves.map(s => {
          const [from, to] = s.split("=")
          return { from, to }
        }),
      }
  if (args.from) {
    if (!args.branch) throw new Error("--from needs --branch")
    if (git(repo, ["status", "--porcelain"]).trim() !== "") throw new Error("the working tree is not clean")
    const [remote, ...rest] = args.from.split("/")
    if (rest.length > 0 && git(repo, ["remote"]).split("\n").includes(remote)) git(repo, ["fetch", remote, rest.join("/")])
    const exists = git(repo, ["branch", "--list", args.branch]).trim() !== ""
    if (exists && !args.force) throw new Error(`branch ${args.branch} exists; pass --force to reset it at ${args.from}`)
    git(repo, ["switch", "-C", args.branch, args.from])
  }
  const moves = expandSpec(spec, trackedFiles(repo))
  const result = runMove(repo, moves, { dryRun: args.dryRun, docs: args.docs })
  if (args.commit && !args.dryRun) {
    // --commit is only reachable on a clean tree reset at --from, so every
    // change in it is this move's.
    git(repo, ["add", "-A"])
    git(repo, ["commit", "-q", "-m", args.commit])
  }
  if (args.json) console.log(JSON.stringify(result, null, 2))
  else {
    const pct = result.moved ? Math.round((100 * result.pureRenames) / result.moved) : 0
    console.log(
      `${result.dryRun ? "[dry run] " : ""}moved ${result.moved} file(s): ${result.pureRenames} pure rename(s) (${pct}%), ${result.movedWithEdits} with rewritten specifiers; ` +
        `${result.otherFilesEdited} other file(s) edited; ${result.specifierEdits} specifier(s), ${result.mockEdits} vi.mock path(s), ${result.mentionEdits} path mention(s) rewritten; ` +
        `${result.mocksCheckedBefore} vi.mock specifier(s) resolve before` +
        (result.dryRun ? "" : `, ${result.mocksCheckedAfter} after`),
    )
    for (const w of result.warnings ?? []) console.log(`warning: old file name still mentioned: ${w}`)
  }
  return 0
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2))
  } catch (err) {
    console.error(`error: ${err.message}`)
    process.exitCode = 1
  }
}
