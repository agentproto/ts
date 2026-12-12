#!/usr/bin/env node
// Import-cycle ratchet for packages/runtime/src.
//
// Builds the internal import graph of the runtime's production files with the
// TypeScript parser and compiler module resolution, keeping only the edges that
// survive type erasure (value imports and re-exports; `import type`, imports
// used only as types, `typeof import()` are dropped; dynamic `import()` is lazy
// and does not take part in module initialisation, so it is dropped too).
// Strongly connected components of that graph are the value cycles.
//
// The check fails when, compared with scripts/runtime-cycles-baseline.json:
//   - a value edge closes a cycle that the baseline does not list (every edge
//     inside a strongly connected component lies on a cycle, so this is
//     exactly "a new value cycle appeared"), or
//   - the largest cyclic component has more files than in the baseline.
// It reports, without failing, when the graph got better than the baseline;
// `--update` rewrites the baseline then.
//
// Usage:
//   node scripts/check-runtime-cycles.mjs              check against the baseline
//   node scripts/check-runtime-cycles.mjs --update     rewrite the baseline (refused
//                                                      when worse, unless --force)
//   node scripts/check-runtime-cycles.mjs --report     print the components
//   options: --root <dir> (default packages/runtime/src), --baseline <file>

import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { isCodeFile, moduleRefs, resolveRelative } from "./lib/ts-module-refs.mjs"

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
export const DEFAULT_ROOT = path.join(REPO, "packages/runtime/src")
export const DEFAULT_BASELINE = path.join(REPO, "scripts/runtime-cycles-baseline.json")

const toPosix = p => p.split(path.sep).join("/")

export function isProductionFile(rel) {
  if (!isCodeFile(rel)) return false
  if (/(^|\/)(__tests__|__fixtures__|__mocks__|fixtures)\//.test(rel)) return false
  return !/\.(test|spec|bench)\.[cm]?[jt]sx?$/.test(rel)
}

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist") continue
    const p = path.join(dir, entry.name)
    if (entry.isDirectory()) walk(p, out)
    else out.push(p)
  }
  return out
}

/**
 * @returns {{ files: string[], edges: Array<{from:string,to:string,kind:string,value:boolean}> }}
 *   paths relative to root, posix separators.
 */
export function buildGraph(root) {
  const files = walk(root)
    .map(abs => toPosix(path.relative(root, abs)))
    .filter(isProductionFile)
    .sort()
  const known = new Set(files)
  const edges = []
  for (const rel of files) {
    const abs = path.join(root, rel)
    for (const r of moduleRefs(abs, fs.readFileSync(abs, "utf8"))) {
      if (r.kind === "mock" || r.kind === "url") continue
      const target = resolveRelative(abs, r.specifier)
      if (!target) continue
      const to = toPosix(path.relative(root, target))
      if (!known.has(to) || to === rel) continue
      edges.push({ from: rel, to, kind: r.kind, value: (r.kind === "import" || r.kind === "export") && r.value })
    }
  }
  return { files, edges }
}

/** Tarjan, iterative. Returns components with more than one file, largest first. */
export function cyclicComponents(files, edges) {
  const adj = new Map(files.map(f => [f, []]))
  for (const e of edges) adj.get(e.from)?.push(e.to)
  const index = new Map()
  const low = new Map()
  const onStack = new Set()
  const stack = []
  const out = []
  let counter = 0
  for (const start of files) {
    if (index.has(start)) continue
    const work = [[start, 0]]
    index.set(start, counter)
    low.set(start, counter++)
    stack.push(start)
    onStack.add(start)
    while (work.length > 0) {
      const frame = work[work.length - 1]
      const [v, i] = frame
      const next = adj.get(v)
      if (i < next.length) {
        frame[1]++
        const w = next[i]
        if (!index.has(w)) {
          index.set(w, counter)
          low.set(w, counter++)
          stack.push(w)
          onStack.add(w)
          work.push([w, 0])
        } else if (onStack.has(w)) low.set(v, Math.min(low.get(v), index.get(w)))
        continue
      }
      work.pop()
      if (work.length > 0) {
        const parent = work[work.length - 1][0]
        low.set(parent, Math.min(low.get(parent), low.get(v)))
      }
      if (low.get(v) === index.get(v)) {
        const comp = []
        let w
        do {
          w = stack.pop()
          onStack.delete(w)
          comp.push(w)
        } while (w !== v)
        if (comp.length > 1) out.push(comp.sort())
      }
    }
  }
  return out.sort((a, b) => b.length - a.length || a[0].localeCompare(b[0]))
}

/** Value edges that lie on a cycle (both ends in the same component). */
export function cyclicEdges(components, edges) {
  const compOf = new Map()
  components.forEach((c, i) => c.forEach(f => compOf.set(f, i)))
  const set = new Set()
  for (const e of edges) {
    const c = compOf.get(e.from)
    if (c !== undefined && c === compOf.get(e.to)) set.add(`${e.from} -> ${e.to}`)
  }
  return [...set].sort()
}

export function measure(root) {
  const { files, edges } = buildGraph(root)
  const valueEdges = edges.filter(e => e.value)
  const components = cyclicComponents(files, valueEdges)
  const allComponents = cyclicComponents(files, edges.filter(e => e.kind !== "dynamic"))
  return {
    files: files.length,
    edges: {
      value: valueEdges.length,
      typeOnly: edges.filter(e => !e.value && e.kind !== "dynamic").length,
      dynamic: edges.filter(e => e.kind === "dynamic").length,
    },
    largestValueComponent: components[0]?.length ?? 0,
    largestComponentCountingTypes: allComponents[0]?.length ?? 0,
    valueComponents: components,
    valueCycleEdges: cyclicEdges(components, valueEdges),
  }
}

export function toBaseline(m) {
  return {
    $comment:
      "Value import cycles of packages/runtime/src, measured by scripts/check-runtime-cycles.mjs. Regenerate with `node scripts/check-runtime-cycles.mjs --update` only when the cycles shrink. Paths are relative to packages/runtime/src.",
    largestValueComponent: m.largestValueComponent,
    valueComponents: m.valueComponents,
    valueCycleEdges: m.valueCycleEdges,
  }
}

/** @returns {{ ok: boolean, errors: string[], notes: string[] }} */
export function compare(m, baseline) {
  const errors = []
  const notes = []
  const known = new Set(baseline.valueCycleEdges)
  const fresh = m.valueCycleEdges.filter(e => !known.has(e))
  if (fresh.length > 0) {
    errors.push(
      `${fresh.length} value import edge(s) close a cycle the baseline does not list:\n` +
        fresh.map(e => `    ${e}`).join("\n") +
        "\n  Break it: import the type with `import type`, move the shared piece into a leaf module, or load it with a dynamic import().",
    )
  }
  if (m.largestValueComponent > baseline.largestValueComponent) {
    errors.push(
      `largest value cycle grew from ${baseline.largestValueComponent} to ${m.largestValueComponent} files:\n` +
        m.valueComponents[0].map(f => `    ${f}`).join("\n"),
    )
  }
  const current = new Set(m.valueCycleEdges)
  const gone = baseline.valueCycleEdges.filter(e => !current.has(e))
  if (errors.length === 0 && (gone.length > 0 || m.largestValueComponent < baseline.largestValueComponent)) {
    notes.push(
      `cycles shrank (largest ${baseline.largestValueComponent} -> ${m.largestValueComponent} files, ${gone.length} cyclic edge(s) gone). ` +
        "Lock it in: node scripts/check-runtime-cycles.mjs --update",
    )
  }
  return { ok: errors.length === 0, errors, notes }
}

function main(argv) {
  const opt = (name, fallback) => {
    const i = argv.indexOf(name)
    if (i < 0) return fallback
    const v = argv[i + 1]
    if (v === undefined || v.startsWith("--")) throw new Error(`${name} needs a value`)
    return path.resolve(v)
  }
  const root = opt("--root", DEFAULT_ROOT)
  const baselinePath = opt("--baseline", DEFAULT_BASELINE)
  const m = measure(root)
  const summary =
    `runtime cycles: ${m.files} files, ${m.edges.value} value edges, ${m.edges.typeOnly} type-only, ${m.edges.dynamic} dynamic; ` +
    `${m.valueComponents.length} value cycle(s), largest ${m.largestValueComponent} files ` +
    `(${m.largestComponentCountingTypes} if type-only imports counted)`
  if (argv.includes("--report")) {
    console.log(summary)
    m.valueComponents.forEach((c, i) => console.log(`\n#${i + 1} (${c.length} files)\n  ${c.join("\n  ")}`))
    return 0
  }
  if (argv.includes("--update")) {
    // The ratchet only tightens: --update refuses a worse graph unless forced.
    if (fs.existsSync(baselinePath) && !argv.includes("--force")) {
      const worse = compare(m, JSON.parse(fs.readFileSync(baselinePath, "utf8")))
      if (!worse.ok) {
        for (const e of worse.errors) console.error(`error: ${e}`)
        console.error("refusing to write a weaker baseline; fix the cycle, or pass --force if a maintainer agreed")
        return 1
      }
    }
    fs.writeFileSync(baselinePath, `${JSON.stringify(toBaseline(m), null, 2)}\n`)
    console.log(`${summary}\nwrote ${toPosix(path.relative(process.cwd(), baselinePath))}`)
    return 0
  }
  if (!fs.existsSync(baselinePath)) {
    console.error(`no baseline at ${baselinePath}; create it with --update`)
    return 1
  }
  const result = compare(m, JSON.parse(fs.readFileSync(baselinePath, "utf8")))
  console.log(summary)
  for (const n of result.notes) console.log(`note: ${n}`)
  for (const e of result.errors) console.error(`error: ${e}`)
  return result.ok ? 0 : 1
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2))
  } catch (err) {
    console.error(`error: ${err.message}`)
    process.exitCode = 1
  }
}
