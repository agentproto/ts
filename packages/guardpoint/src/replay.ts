/**
 * Replay a corpus against a rules pack, optionally comparing it to a baseline
 * pack. The report counts per-rule confusion (tp/fp/tn/fn), records every
 * change between the baseline and the new pack, and refuses a replay whose
 * gates fail: an unintended lifted block, a new block on an expected pass, or
 * a false-positive rate upper bound above the ceiling. The ceiling comes from
 * the `maxFpRateUpper95` option, else the new pack's manifest field, else 0.10.
 */

import { compilePack } from "./compile.js"
import type { CorpusCase } from "./corpus.js"
import { evaluate, type GuardVerdict } from "./evaluate.js"
import type { Mode, RulesPack } from "./pack.js"
import { wilsonUpper95, type ReplayReport, type RuleReport } from "./report.js"

export interface ReplayOptions {
  /**
   * Maximum allowed upper bound of the 95% Wilson interval. Overrides the new
   * pack's `maxFpRateUpper95` manifest field. Default 0.10.
   */
  maxFpRateUpper95?: number
}

const DEFAULT_MAX_FP_RATE_UPPER95 = 0.1
const REPLAY_SEAM = {
  canRewrite: true,
  canHold: true,
  canAnnotate: true,
  budgetMs: 3_000,
} as const

interface Counts {
  tp: number
  fp: number
  tn: number
  fn: number
  newBlocks: number
  liftedBlocks: number
}

function emptyCounts(): Counts {
  return { tp: 0, fp: 0, tn: 0, fn: 0, newBlocks: 0, liftedBlocks: 0 }
}

function modeOf(pack: RulesPack, ruleId: string): Mode {
  return pack.manifest.modes?.[ruleId] ?? "enforce"
}

/**
 * A rule fires when the verdict names it and the disposition is not `pass`.
 * A shadow rule still names itself and records the observation while the
 * applied disposition stays `pass`; that counts as a match too.
 */
function fired(verdict: GuardVerdict, ruleId: string): boolean {
  const named = verdict.ruleId === ruleId || verdict.observed?.ruleId === ruleId
  if (!named) return false
  if (verdict.disposition !== "pass") return true
  return verdict.observed?.ruleId === ruleId
}

function verdictOf(fire: boolean): "fire" | "pass" {
  return fire ? "fire" : "pass"
}

export async function replay(
  pack: RulesPack,
  baseline: RulesPack | undefined,
  corpus: CorpusCase[],
  opts: ReplayOptions = {},
): Promise<ReplayReport> {
  const maxFpRate =
    opts.maxFpRateUpper95 ??
    pack.manifest.maxFpRateUpper95 ??
    DEFAULT_MAX_FP_RATE_UPPER95
  const compiled = compilePack(pack, pack.manifest.digest ?? "")
  const baselineCompiled =
    baseline === undefined ? undefined : compilePack(baseline, baseline.manifest.digest ?? "")

  const byRule = new Map<string, Counts>()
  const diffs: ReplayReport["diffs"] = []
  const failures: string[] = []

  for (const testCase of corpus) {
    const after = await evaluate({
      seam: REPLAY_SEAM,
      pack,
      compiled,
      projection: testCase.projection,
    })
    const before =
      baseline === undefined || baselineCompiled === undefined
        ? undefined
        : await evaluate({
            seam: REPLAY_SEAM,
            pack: baseline,
            compiled: baselineCompiled,
            projection: testCase.projection,
          })

    for (const [ruleId, expected] of Object.entries(testCase.expected)) {
      const mode = modeOf(pack, ruleId)
      if (mode === "off") continue

      let counts = byRule.get(ruleId)
      if (counts === undefined) {
        counts = emptyCounts()
        byRule.set(ruleId, counts)
      }

      const afterFire = fired(after, ruleId)
      if (expected === "fire") {
        if (afterFire) counts.tp++
        else counts.fn++
      } else if (afterFire) {
        counts.fp++
      } else {
        counts.tn++
      }

      if (before === undefined) continue
      const beforeFire = fired(before, ruleId)
      if (beforeFire === afterFire) continue

      diffs.push({
        caseId: testCase.id,
        ruleId,
        before: verdictOf(beforeFire),
        after: verdictOf(afterFire),
      })

      if (!beforeFire && afterFire) {
        if (mode === "shadow") continue
        counts.newBlocks++
        if (expected === "pass") {
          failures.push(
            `new block: case "${testCase.id}" expects "${ruleId}" to pass but the new pack fires it`,
          )
        }
      } else {
        counts.liftedBlocks++
        if (testCase.change !== "intended") {
          failures.push(
            `lifted block: case "${testCase.id}" no longer fires "${ruleId}" and is not marked change: "intended"`,
          )
        }
      }
    }
  }

  const perRule: Record<string, RuleReport> = {}
  for (const ruleId of [...byRule.keys()].sort()) {
    const counts = byRule.get(ruleId)!
    const trials = counts.fp + counts.tn
    perRule[ruleId] = {
      tp: counts.tp,
      fp: counts.fp,
      tn: counts.tn,
      fn: counts.fn,
      newBlocks: counts.newBlocks,
      liftedBlocks: counts.liftedBlocks,
      fpRateUpper95: trials === 0 ? 0 : wilsonUpper95(counts.fp, trials),
    }
  }

  for (const [ruleId, report] of Object.entries(perRule)) {
    if (report.fp + report.tn === 0) continue
    if (report.fpRateUpper95 > maxFpRate) {
      failures.push(
        `fp rate: "${ruleId}" has a 95% upper bound of ${report.fpRateUpper95.toFixed(3)} above ${maxFpRate}`,
      )
    }
  }

  return { perRule, diffs, gates: { ok: failures.length === 0, failures } }
}
