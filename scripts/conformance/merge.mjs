#!/usr/bin/env node
/**
 * Merges the result files of the parallel conformance jobs into the one
 * conformance-result.json (and its matrix in the job summary) that a single
 * job used to write. Contract: ./contract.mjs.
 *
 *   node scripts/conformance/merge.mjs --dir <dir with conformance-result*.json> [--out conformance-result.json]
 */
import { appendFileSync, existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { gateVerdict, renderMatrix, validateResult } from "./contract.mjs"

/**
 * One result out of the per-job results. The gate is recomputed over all the
 * cells: a verdict made on a partial lane is not the verdict of the run.
 * Known failures were applied by each job already. Pure.
 */
export function mergeResults(results) {
  if (results.length === 0) throw new Error("no result to merge")
  const [first] = results
  const merged = {
    ...first,
    startedAt: results.map((r) => r.startedAt).filter(Boolean).sort()[0],
    finishedAt: results.map((r) => r.finishedAt).filter(Boolean).sort().at(-1),
    boxes: {},
    adapters: {},
    cells: [],
    staleKnownFailures: [],
  }
  for (const r of results) {
    if (r.contractVersion !== first.contractVersion || r.placement !== first.placement) throw new Error("results of different contracts or placements cannot be merged")
    merged.cells.push(...r.cells)
    merged.staleKnownFailures.push(...(r.staleKnownFailures ?? []))
    for (const [slug, box] of Object.entries(r.boxes ?? {})) merged.boxes[slug in merged.boxes ? `${slug} (${r.cells.map((c) => c.scenario).join("+")})` : slug] = box
    for (const [slug, record] of Object.entries(r.adapters ?? {})) {
      const have = merged.adapters[slug]
      merged.adapters[slug] = have ? { ...record, ...have, costUsd: (have.costUsd ?? 0) + (record.costUsd ?? 0) } : record
    }
  }
  const bumped = [...new Set(results.flatMap((r) => r.gate?.bumped ?? []))]
  merged.totalCostUsd = Object.values(merged.adapters).reduce((sum, a) => sum + (a.costUsd ?? 0), 0)
  merged.gate = { ...gateVerdict(merged.cells, bumped), bumped }
  return validateResult(merged)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2)
  const flag = (n, d) => {
    const i = argv.indexOf(n)
    return i === -1 ? d : argv[i + 1]
  }
  const dir = resolve(flag("--dir", "."))
  // No artifact at all (every lane failed before uploading): nothing to merge, not an error here.
  if (!existsSync(dir)) {
    console.log(`no result directory at ${dir}: nothing to merge`)
    process.exit(0)
  }
  const files = readdirSync(dir, { recursive: true }).filter((f) => /(^|[\\/])conformance-result[^\\/]*\.json$/.test(String(f)) && !/merged/.test(String(f)))
  if (files.length === 0) {
    console.log("no per-job result found: nothing to merge")
    process.exit(0)
  }
  const merged = mergeResults(files.map((f) => JSON.parse(readFileSync(join(dir, String(f)), "utf8"))))
  writeFileSync(resolve(flag("--out", "conformance-result.json")), `${JSON.stringify(merged, null, 2)}\n`)
  const md = renderMatrix(merged)
  console.log(md)
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, md)
}
