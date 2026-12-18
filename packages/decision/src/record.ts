/**
 * Decision records with sampling (AIP-65 section 8 plus the sampled-records
 * amendment): a per-tick decision would write thousands of lines an hour, so a
 * routine decision is kept with probability `sample`, while fallbacks,
 * disagreements between rungs and fired rules are ALWAYS kept. Every line says
 * which rate and reason admitted it, so audit and eval math can weight the
 * uniformly sampled part and treat the forced part separately.
 *
 * No fs: a host supplies a `DecisionSink`. Inputs are never stored.
 */

import type { Decision } from "./ladder.js"

export const DECISION_RECORD_SCHEMA = "agentproto.decision.record/v1" as const

export type RecordReason = "sampled" | "fallback" | "disagreement" | "rule-fired"

export interface RecordSampling {
  /** The uniform sampling rate that applied to this decision. */
  readonly rate: number
  /** Why the line exists: `sampled` (drawn at `rate`) or a forced reason. */
  readonly why: RecordReason
}

export interface DecisionRecordLine {
  readonly schema: typeof DECISION_RECORD_SCHEMA
  readonly sampling: RecordSampling
  readonly decision: Decision
}

/** Where lines go. May be sync or async; a failing sink never fails a decision. */
export interface DecisionSink {
  write(line: DecisionRecordLine): void | Promise<void>
}

export function toRecordLine(decision: Decision, sampling: RecordSampling): DecisionRecordLine {
  return { schema: DECISION_RECORD_SCHEMA, sampling, decision }
}

/** The forced reason for keeping a decision whatever the rate, or null. */
export function forcedRecordReason(decision: Decision): Exclude<RecordReason, "sampled"> | null {
  if (decision.status === "undecided" || decision.decidedBy === "fallback") return "fallback"
  const picks = new Set<string>()
  for (const t of decision.rungs) if (t.result) picks.add(t.result.value)
  if (picks.size > 1) return "disagreement"
  if (decision.decidedBy === "floor") return "rule-fired"
  const decider = decision.rungs.find(t => t.rung === decision.decidedBy)
  if (decider?.kind === "rules" || decision.rungs.some(rung => rung.rule !== undefined)) return "rule-fired"
  return null
}

export interface RecordOptions {
  /** Rate in [0,1] for routine decisions. Default 1. */
  readonly sample?: number
  readonly random?: () => number
  readonly sink: DecisionSink
}

/** Write the decision to the sink when sampling admits it. Never throws.
 *  Resolves to the line written, or null. */
export async function recordDecision(decision: Decision, opts: RecordOptions): Promise<DecisionRecordLine | null> {
  const rate = Math.min(1, Math.max(0, opts.sample ?? 1))
  const forced = forcedRecordReason(decision)
  let sampling: RecordSampling | null = null
  if (forced) sampling = { rate, why: forced }
  else if (rate >= 1 || (opts.random ?? Math.random)() < rate) sampling = { rate, why: "sampled" }
  if (!sampling) return null
  const line = toRecordLine(decision, sampling)
  try {
    const out = opts.sink.write(line)
    if (out && typeof (out as Promise<void>).catch === "function") (out as Promise<void>).catch(() => {})
  } catch {
    // a sink must never break a decision
  }
  return line
}

/** In-memory sink, bounded (oldest dropped). For tests and small pages. */
export function createMemorySink(cap = 1000): DecisionSink & { readonly lines: DecisionRecordLine[] } {
  const lines: DecisionRecordLine[] = []
  return {
    lines,
    write(line) {
      lines.push(line)
      while (lines.length > cap) lines.shift()
    },
  }
}
