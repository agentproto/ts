import type { DebateResponse, DropClass, Exposure, QuoteCheck } from "./types.js"

export type JuryStatus = "consensus" | "partial" | "split" | "incomplete" | "interrupted"

export type Position = { readonly jurorId: string; readonly score: number; readonly reason: string }

export type FinalEntry = {
  readonly criterion: string
  /** A score a juror gave, or null. Never a mean. */
  readonly score: number | null
  readonly agreed: boolean
  readonly method: "consensus" | "vote" | "chair" | null
  readonly range: readonly [number, number] | null
  /** Positions outside the final score (vote and chair only). */
  readonly dissent: readonly Position[]
}

export type BlindEntry = {
  readonly criterion: string
  readonly score: number
  readonly reason: string
  readonly quotes: readonly string[]
  readonly quoteCheck: QuoteCheck
}

export type Change = {
  readonly jurorId: string
  readonly criterion: string
  readonly from: number
  readonly to: number
  readonly round: number
  readonly reason: string | null
  /** The score moved and no reason was given. */
  readonly unexplained: boolean
  readonly movedToward: string | null
}

export type Influence = {
  /** criterion → mover → juror moved toward → count */
  readonly byCriterion: Readonly<Record<string, Readonly<Record<string, Readonly<Record<string, number>>>>>>
  readonly movesTowardLongestReason: number
  readonly totalMoves: number
}

export type JurorCostSummary = {
  readonly inputTokens: number
  readonly outputTokens: number
  readonly usd: number
  readonly billing: "metered" | "subscription"
}

export type JuryReport = {
  readonly status: JuryStatus
  readonly blind: Readonly<Record<string, readonly BlindEntry[]>>
  readonly debate: readonly {
    readonly round: number
    readonly responses: readonly (DebateResponse & { readonly unexplained: boolean })[]
  }[]
  readonly final: readonly FinalEntry[]
  readonly changes: readonly Change[]
  readonly influence: Influence
  /** For comparison only; never a result. */
  readonly reference: Readonly<Record<string, { readonly mean: number; readonly median: number }>>
  readonly disagreements: readonly {
    readonly criterion: string
    readonly range: readonly [number, number]
    readonly positions: readonly Position[]
  }[]
  /** Criteria whose spread exceeds the escalation threshold after the blind round. */
  readonly escalation: { readonly triggered: boolean; readonly criteria: readonly string[] }
  readonly cost: {
    readonly perJuror: Readonly<Record<string, JurorCostSummary>>
    readonly totalUsd: number
    readonly totalInputTokens: number
    readonly totalOutputTokens: number
    readonly durationMs: number
  }
  readonly traces: {
    readonly protocolVersion: number
    readonly criteriaFingerprint: string
    readonly instructionsFingerprint: string
    readonly sessions: Readonly<Record<string, { sessionIds: readonly string[]; transcriptPaths: readonly string[] }>>
  }
  readonly dropped: readonly { jurorId: string; round: number; class: DropClass; message: string }[]
  readonly recipients: readonly { jurorId: string; exposure: Exposure; harness?: string; model?: string }[]
  readonly journal?: string
  readonly stopReason?: "cost-cap" | "no-movement"
}
