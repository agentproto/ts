#!/usr/bin/env node
/**
 * `guardpoint replay`: load a pack (and an optional baseline pack), replay a
 * corpus, print the per-rule table, the diffs and the gate failures. Exit 1
 * when a gate fails, 2 on a load error, 0 otherwise.
 */

import { realpathSync } from "node:fs"
import { parseArgs } from "node:util"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { loadCorpus } from "./corpus.js"
import { loadPack } from "./pack.js"
import { replay } from "./replay.js"
import type { ReplayReport } from "./report.js"

const USAGE =
  "Usage: guardpoint replay <pack-dir> [--baseline <dir>] [--corpus <dir>] [--max-fp-rate <n>] [--json]\n" +
  "--max-fp-rate overrides the pack's maxFpRateUpper95 manifest field (default 0.10)."

export interface CliIo {
  out(line: string): void
  err(line: string): void
}

const DEFAULT_IO: CliIo = {
  out: line => process.stdout.write(`${line}\n`),
  err: line => process.stderr.write(`${line}\n`),
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function printReport(report: ReplayReport, io: CliIo): void {
  const header = ["rule", "tp", "fp", "tn", "fn", "newBlocks", "liftedBlocks", "fpRateUpper95"]
  const rows = Object.entries(report.perRule).map(([ruleId, rule]) => [
    ruleId,
    String(rule.tp),
    String(rule.fp),
    String(rule.tn),
    String(rule.fn),
    String(rule.newBlocks),
    String(rule.liftedBlocks),
    rule.fpRateUpper95.toFixed(3),
  ])
  const widths = header.map((cell, index) =>
    Math.max(cell.length, ...rows.map(row => row[index]!.length)),
  )
  const line = (row: string[]): string =>
    row.map((cell, index) => cell.padEnd(widths[index]!)).join("  ").trimEnd()

  io.out(line(header))
  for (const row of rows) io.out(line(row))

  if (report.diffs.length > 0) {
    io.out("")
    io.out("diffs:")
    for (const diff of report.diffs) {
      io.out(`  ${diff.caseId} ${diff.ruleId}: ${diff.before} -> ${diff.after}`)
    }
  }

  io.out("")
  if (report.gates.ok) {
    io.out("gates: ok")
  } else {
    io.out("gates: failed")
    for (const failure of report.gates.failures) io.out(`  ${failure}`)
  }
}

export async function main(argv: readonly string[], io: CliIo = DEFAULT_IO): Promise<number> {
  let parsed
  try {
    parsed = parseArgs({
      args: [...argv],
      allowPositionals: true,
      options: {
        baseline: { type: "string" },
        corpus: { type: "string" },
        "max-fp-rate": { type: "string" },
        json: { type: "boolean" },
      },
    })
  } catch (err) {
    io.err(`guardpoint: ${errorMessage(err)}`)
    io.err(USAGE)
    return 2
  }

  if (parsed.positionals[0] !== "replay" || parsed.positionals.length !== 2) {
    io.err(USAGE)
    return 2
  }
  const packDir = parsed.positionals[1]!

  let maxFpRate: number | undefined
  const rawMaxFpRate = parsed.values["max-fp-rate"]
  if (rawMaxFpRate !== undefined) {
    maxFpRate = Number(rawMaxFpRate)
    if (rawMaxFpRate.trim() === "" || !Number.isFinite(maxFpRate) || maxFpRate < 0 || maxFpRate > 1) {
      io.err(`guardpoint: --max-fp-rate must be a number between 0 and 1, got "${rawMaxFpRate}"`)
      return 2
    }
  }

  const loadedPack = await loadPack(packDir)
  if (!loadedPack.ok) {
    for (const error of loadedPack.errors) io.err(`guardpoint: ${error}`)
    return 2
  }

  let baselinePack
  if (parsed.values.baseline !== undefined) {
    const loadedBaseline = await loadPack(parsed.values.baseline)
    if (!loadedBaseline.ok) {
      for (const error of loadedBaseline.errors) io.err(`guardpoint: baseline: ${error}`)
      return 2
    }
    baselinePack = loadedBaseline.pack
  }

  const corpusDir =
    parsed.values.corpus ?? resolve(packDir, loadedPack.pack.manifest.cases ?? "cases")
  const loadedCorpus = await loadCorpus(corpusDir)
  if (!loadedCorpus.ok) {
    for (const error of loadedCorpus.errors) io.err(`guardpoint: ${error}`)
    return 2
  }

  const report = await replay(
    loadedPack.pack,
    baselinePack,
    loadedCorpus.cases,
    maxFpRate === undefined ? {} : { maxFpRateUpper95: maxFpRate },
  )

  if (parsed.values.json === true) io.out(JSON.stringify(report, null, 2))
  else printReport(report, io)

  return report.gates.ok ? 0 : 1
}

/** True when `invoked` (argv[1], possibly an npm bin symlink) is this module. */
export function isDirectInvocation(invoked: string | undefined, moduleUrl: string): boolean {
  if (invoked === undefined) return false
  try {
    return moduleUrl === pathToFileURL(realpathSync(invoked)).href
  } catch {
    return false
  }
}

if (isDirectInvocation(process.argv[1], import.meta.url)) {
  main(process.argv.slice(2)).then(
    code => {
      process.exitCode = code
    },
    err => {
      process.stderr.write(`guardpoint: ${errorMessage(err)}\n`)
      process.exitCode = 1
    },
  )
}
