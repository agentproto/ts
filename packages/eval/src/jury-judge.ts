import {
  runJury,
  type JournalPort,
  type JurorPort,
  type JuryReport,
  type JuryRequest,
} from "@agentproto/jury"
import type { JsonValue } from "./json.js"
import type { JudgeFn, JudgeVerdict } from "./judge.js"

/**
 * `juryJudge` — a {@link JudgeFn} backed by a jury (`@agentproto/jury`).
 *
 * Independent jurors score blind, see each other's anonymised scores, debate
 * for a bounded number of rounds, then agree or disagree explicitly. This
 * adapter keeps that honesty on the way back to the single-score judge shape:
 * when the jurors did not agree, the verdict says so (`agreed: false`,
 * `score: null`) and carries no averaged value. `value` is then a placeholder
 * `0` with `passed: false`, never a score — read `agreed` before `value`.
 *
 * Only `consensus` counts as agreement: a criterion settled by a `vote` or a
 * `chair` protocol (a ruling over remaining dissent) is reported as not agreed;
 * its ruling stays in `report.final`.
 *
 * Composed through `llmJudge` / `makeLlmJudgeDriver`, which only keep
 * `value`, `passed` and `rationale`, a split jury looks like a score of 0
 * except for the `NO AGREEMENT` rationale: when it matters, call the judge
 * directly and read `agreed` / `report`.
 */

/** Default scale of the single criterion built from the free-form `criteria` string. */
const DEFAULT_SCALE = { min: 0, max: 10, step: 1 } as const

/** Per-criterion outcome, normalised to [0, 1] when the jurors agreed. */
export interface JuryCriterionOutcome {
  readonly criterion: string
  /** The agreed score on the criterion's own scale, or null. */
  readonly rawScore: number | null
  /** `rawScore` rescaled to [0, 1], or null when there is no agreement. */
  readonly score: number | null
  readonly agreed: boolean
}

/**
 * What {@link juryJudge} returns: a {@link JudgeVerdict} plus the explicit
 * agreement signal and the full jury report.
 */
export interface JuryJudgeVerdict extends JudgeVerdict {
  /**
   * True only when every criterion was settled by the remaining jurors
   * (every criterion settled by `consensus`). When false, `value` is the placeholder 0.
   */
  readonly agreed: boolean
  /**
   * The score in [0, 1] the jurors agreed on, or null when they did not.
   * With several criteria it is the mean of the per-criterion agreed scores
   * (equal weight), and only exists when all of them are agreed.
   */
  readonly score: number | null
  readonly outcomes: readonly JuryCriterionOutcome[]
  /** The complete report: blind ballots, debate, changes, disagreements, cost. */
  readonly report: JuryReport
}

export interface JuryJudgeOptions {
  /** The injected juror port (a session host, a direct model call, a fake). */
  readonly juror: JurorPort
  /** Inline jurors. Hosts resolve a named jury to this list before calling. */
  readonly jurors: NonNullable<JuryRequest["jurors"]>
  /**
   * Grading criteria. Omitted: one criterion `overall`, scale 0..10, whose
   * description is the `criteria` string the judge is called with.
   */
  readonly criteria?: JuryRequest["criteria"]
  /** Protocol overrides (rounds, tolerance, kind, exposure, …). */
  readonly protocol?: JuryRequest["protocol"]
  /** Title shown to the jurors. Default `"Evaluated output"`. */
  readonly title?: string
  /** Default `"private"`: the most restrictive. */
  readonly sensitivity?: "public" | "private"
  readonly facts?: JuryRequest["facts"]
  readonly exclude?: JuryRequest["exclude"]
  readonly journal?: JournalPort
  readonly signal?: AbortSignal
  readonly seed?: number
}

const toText = (value: JsonValue): string =>
  typeof value === "string" ? value : JSON.stringify(value, null, 2)

const normalise = (raw: number, scale: { min: number; max: number }): number =>
  (raw - scale.min) / (scale.max - scale.min)

/** A {@link JudgeFn} whose verdict carries the agreement signal and the report. */
export type JuryJudgeFn = (args: Parameters<JudgeFn>[0]) => Promise<JuryJudgeVerdict>

/** Build a {@link JudgeFn} whose verdict comes from a jury. */
export function juryJudge(opts: JuryJudgeOptions): JuryJudgeFn {
  return async ({ output, criteria, expected }) => {
    const grid: JuryRequest["criteria"] = opts.criteria?.length
      ? opts.criteria
      : [
          {
            id: "overall",
            label: "Overall",
            description: criteria,
            scale: { ...DEFAULT_SCALE },
            evidence: "none",
          },
        ]
    const context = [
      opts.criteria?.length ? `Grading criteria:\n${criteria}` : "",
      expected === undefined ? "" : `Reference value:\n${toText(expected)}`,
    ]
      .filter(Boolean)
      .join("\n\n")

    const request: JuryRequest = {
      subject: {
        title: opts.title ?? "Evaluated output",
        parts: [{ id: "output", kind: "text", text: toText(output) }],
        ...(context ? { context } : {}),
        sensitivity: opts.sensitivity ?? "private",
      },
      criteria: grid,
      jurors: [...opts.jurors],
      ...(opts.protocol ? { protocol: opts.protocol } : {}),
      ...(opts.facts ? { facts: opts.facts } : {}),
      ...(opts.exclude ? { exclude: opts.exclude } : {}),
    }

    const report = await runJury(request, {
      juror: opts.juror,
      ...(opts.journal ? { journal: opts.journal } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
      ...(opts.seed === undefined ? {} : { seed: opts.seed }),
    })

    const outcomes: JuryCriterionOutcome[] = grid.map((c) => {
      const entry = report.final.find((f) => f.criterion === c.id)
      // A vote or a chair settles a criterion the jurors still disagreed on:
      // that is a ruling, not agreement, so only `consensus` counts here.
      const raw =
        entry?.agreed && entry.method === "consensus" && entry.score !== null
          ? entry.score
          : null
      return {
        criterion: c.id,
        rawScore: raw,
        score: raw === null ? null : Math.min(1, Math.max(0, normalise(raw, c.scale))),
        agreed: raw !== null,
      }
    })

    const agreed = report.status === "consensus" && outcomes.every((o) => o.agreed)
    if (!agreed) {
      const open = outcomes.filter((o) => !o.agreed).map((o) => o.criterion)
      return {
        value: 0,
        passed: false,
        agreed: false,
        score: null,
        outcomes,
        report,
        rationale:
          report.status === "incomplete" || report.status === "interrupted"
            ? `NO AGREEMENT: jury ${report.status}.`
            : `NO AGREEMENT on: ${open.join(", ")}.`,
      }
    }
    const score = outcomes.reduce((sum, o) => sum + (o.score as number), 0) / outcomes.length
    return {
      value: score,
      agreed: true,
      score,
      outcomes,
      report,
      rationale: `Jury agreed (${outcomes.map((o) => `${o.criterion}=${o.rawScore}`).join(", ")}).`,
    }
  }
}
