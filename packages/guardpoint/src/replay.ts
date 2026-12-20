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
 * A rule fires when its condition matched and it asks for something other than
 * `pass`, whatever its mode: a shadow rule is measured as well. Outcome is
 * carried by the verdict (same as evaluate): an `ok` match is a pass, not a fire.
 */
function fired(verdict: GuardVerdict, ruleId: string): boolean {
  return verdict.matches.some(match => match.ruleId === ruleId && match.would !== "pass")
}

/** A rule applies only in enforce mode: warn annotates and shadow observes. */
function applied(verdict: GuardVerdict, ruleId: string): boolean {
  return verdict.matches.some(
    match => match.ruleId === ruleId && match.would !== "pass" && match.mode === "enforce",
  )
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
  if (!Number.isFinite(maxFpRate) || maxFpRate < 0 || maxFpRate > 1) {
    throw new RangeError("maxFpRateUpper95 must be a number between 0 and 1")
  }
  const compiled = compilePack(pack, pack.digest ?? pack.manifest.digest ?? "")
  const baselineCompiled =
    baseline === undefined
      ? undefined
      : compilePack(baseline, baseline.digest ?? baseline.manifest.digest ?? "")
  const knownRules = new Set(pack.rules.map(rule => rule.id))

  const byRule = new Map<string, Counts>()
  const diffs: ReplayReport["diffs"] = []
  const failures: string[] = []
  if (corpus.length === 0) failures.push("empty corpus: no case to replay")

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

    for (const ruleId of Object.keys(testCase.expected)) {
      if (!knownRules.has(ruleId)) {
        failures.push(`unknown rule: case "${testCase.id}" expects "${ruleId}", which the pack does not define`)
      }
    }
    // Rules that fire in either pack are compared even when the case does not
    // list them, so a rule cannot slip past the gates by omission.
    const ruleIds = new Set<string>(
      Object.keys(testCase.expected).filter(ruleId => knownRules.has(ruleId)),
    )
    for (const verdict of [after, before]) {
      for (const match of verdict?.matches ?? []) {
        if (match.would !== "pass") ruleIds.add(match.ruleId)
      }
    }

    for (const ruleId of ruleIds) {
      const expected = testCase.expected[ruleId]
      const mode = modeOf(pack, ruleId)

      let counts = byRule.get(ruleId)
      if (counts === undefined) {
        counts = emptyCounts()
        if (mode !== "off") byRule.set(ruleId, counts)
      }

      const afterFire = fired(after, ruleId)
      if (mode !== "off" && expected !== undefined) {
        if (expected === "fire") {
          if (afterFire) counts.tp++
          else {
            counts.fn++
            if (testCase.change !== "intended") failures.push(
              `missed fire: case "${testCase.id}" expects "${ruleId}" to fire but the pack does not`,
            )
          }
        } else if (afterFire) {
          counts.fp++
        } else {
          counts.tn++
        }
      }

      if (before === undefined) continue
      const beforeFire = applied(before, ruleId)
      const afterApplied = applied(after, ruleId)
      if (beforeFire === afterApplied) continue

      diffs.push({
        caseId: testCase.id,
        ruleId,
        before: verdictOf(beforeFire),
        after: verdictOf(afterApplied),
      })

      if (!beforeFire && afterApplied) {
        counts.newBlocks++
        byRule.set(ruleId, counts)
        if (expected === "pass") {
          failures.push(
            `new block: case "${testCase.id}" expects "${ruleId}" to pass but the new pack fires it`,
          )
        }
      } else {
        counts.liftedBlocks++
        byRule.set(ruleId, counts)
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
