import { z } from "zod"

export const PROTOCOL_VERSION = 1

export const EXPOSURES = ["local", "first-party", "third-party"] as const
export type Exposure = (typeof EXPOSURES)[number]

export const DROP_CLASSES = [
  "spawn",
  "empty",
  "timeout",
  "invalid-json",
  "schema",
  "unreadable",
  "policy",
] as const
export type DropClass = (typeof DROP_CLASSES)[number]

const id = z.string().min(1)

export const SubjectPartSchema = z
  .object({
    id,
    kind: z.enum(["text", "file", "image"]),
    label: z.string().optional(),
    text: z.string().optional(),
    path: z.string().optional(),
  })
  .superRefine((p, ctx) => {
    if (p.kind === "text" && p.text === undefined) {
      ctx.addIssue({ code: "custom", message: "a text part needs `text`" })
    }
    if (p.kind !== "text" && !p.path) {
      ctx.addIssue({ code: "custom", message: "a file or image part needs `path`" })
    }
  })

export const SubjectSchema = z.object({
  title: z.string(),
  parts: z.array(SubjectPartSchema).min(1),
  context: z.string().optional(),
  sensitivity: z.enum(["public", "private"]),
  root: z.string().optional(),
})

export const CriterionSchema = z
  .object({
    id,
    label: z.string(),
    description: z.string().optional(),
    scale: z.object({
      min: z.number(),
      max: z.number(),
      step: z.number().positive().default(1),
    }),
    anchors: z.record(z.string(), z.string()).optional(),
    evidence: z.enum(["quote", "region", "none"]).default("none"),
  })
  .refine((c) => c.scale.min < c.scale.max, { message: "scale.min must be below scale.max" })

export const JurorSpecSchema = z.object({
  id,
  harness: z.string().optional(),
  model: z.string().optional(),
  profile: z.string().optional(),
  spawnPreset: z.string().optional(),
  effort: z.string().optional(),
  family: z.string().optional(),
  role: z.enum(["juror", "chair"]).default("juror"),
  exposure: z.enum(EXPOSURES).default("third-party"),
})

export const ProtocolSchema = z
  .object({
    kind: z.enum(["deliberation", "vote", "chair", "blind-only"]).default("deliberation"),
    maxRounds: z.number().int().min(0).default(2),
    tolerance: z.number().min(0).default(0),
    anonymize: z.boolean().default(true),
    escalate: z.enum(["always", "on-disagreement"]).default("always"),
    escalateThreshold: z.number().min(0).optional(),
    minJurors: z.number().int().min(1).default(2),
    roundTimeoutMs: z.number().int().positive().optional(),
    totalTimeoutMs: z.number().int().positive().optional(),
    maxCostUsd: z.number().positive().optional(),
    allowExposure: z.array(z.enum(EXPOSURES)).default(["local"]),
    reasonMaxChars: z.number().int().positive().default(280),
  })
  .refine((p) => p.escalate !== "on-disagreement" || p.escalateThreshold !== undefined, {
    message: "escalateThreshold is required when escalate is 'on-disagreement'",
  })

export const FactSchema = z.object({ id, text: z.string() })

export const JuryRequestSchema = z
  .object({
    subject: SubjectSchema,
    criteria: z.array(CriterionSchema).min(1),
    jury: z.string().optional(),
    jurors: z.array(JurorSpecSchema).optional(),
    protocol: ProtocolSchema.default(() => ProtocolSchema.parse({})),
    facts: z.array(FactSchema).optional(),
    exclude: z.array(z.string()).optional(),
    batchId: z.string().optional(),
  })
  .superRefine((r, ctx) => {
    if (!r.jury && !r.jurors) {
      ctx.addIssue({ code: "custom", message: "give `jury` or `jurors`" })
    }
    const ids = new Set<string>()
    for (const c of r.criteria) {
      if (ids.has(c.id)) ctx.addIssue({ code: "custom", message: `duplicate criterion ${c.id}` })
      ids.add(c.id)
    }
    const jids = new Set<string>()
    for (const j of r.jurors ?? []) {
      if (jids.has(j.id)) ctx.addIssue({ code: "custom", message: `duplicate juror ${j.id}` })
      jids.add(j.id)
    }
  })

export type SubjectPart = z.output<typeof SubjectPartSchema>
export type Subject = z.output<typeof SubjectSchema>
export type Criterion = z.output<typeof CriterionSchema>
export type JurorSpec = z.output<typeof JurorSpecSchema>
export type Protocol = z.output<typeof ProtocolSchema>
export type JuryRequest = z.input<typeof JuryRequestSchema>
export type ResolvedJuryRequest = z.output<typeof JuryRequestSchema>

// ── Ballots ──

export type QuoteCheck = "verified" | "not-found" | "region" | "none"

export type BallotEntry = {
  readonly criterion: string
  readonly score: number
  readonly reason: string
  readonly quotes: readonly string[]
  readonly region?: string
  readonly quoteCheck: QuoteCheck
}

export type Ballot = {
  readonly jurorId: string
  readonly entries: readonly BallotEntry[]
}

export type DebateResponse = {
  readonly jurorId: string
  readonly criterion: string
  readonly action: "keep" | "revise"
  readonly score: number
  readonly argument?: string
  /** The juror answered (resolved from the anonymous label), when named. */
  readonly replyTo: string | null
  readonly quotes: readonly string[]
  readonly quoteCheck: QuoteCheck
}

// ── Cost ──

export type JurorCost = {
  readonly inputTokens?: number
  readonly outputTokens?: number
  readonly usd?: number
  readonly billing: "metered" | "subscription"
}

// ── Ports ──

export type JurorPhase = "blind" | "debate" | "chair"

export type JurorCall = {
  readonly jurorId: string
  readonly spec: JurorSpec
  readonly round: number
  readonly phase: JurorPhase
  /** What to send for this turn. */
  readonly prompt: string
  /**
   * Instructions, subject and the juror's own earlier ballots. A host that
   * runs a stateful session sends it only when `freshSession` is true; a
   * stateless port sends it every time.
   */
  readonly context: string
  /** True on the first call of this run for this juror, and after a resume. */
  readonly freshSession: boolean
  /** True when this is the one retry of a malformed answer. */
  readonly retry: boolean
  readonly timeoutMs?: number
  readonly signal?: AbortSignal
}

export type JurorReply =
  | {
      readonly ok: true
      readonly text: string
      readonly cost?: JurorCost
      readonly sessionId?: string
      readonly transcriptPath?: string
    }
  | {
      readonly ok: false
      readonly class: DropClass
      readonly message?: string
      readonly cost?: JurorCost
    }

export interface JurorPort {
  call(call: JurorCall): Promise<JurorReply>
}

// ── Journal (shape of the AIP-48 conversation substrate) ──

export type JournalTurn = {
  readonly id: string
  readonly participantId: string
  readonly content: string
  readonly timestamp: string
  readonly meta?: Readonly<Record<string, unknown>>
}

export type JournalTurnInput = Omit<JournalTurn, "id" | "timestamp"> & { readonly timestamp?: string }

export interface JournalPort {
  readonly kind: string
  /** Where the journal lives, when it has a location worth reporting. */
  readonly location?: string
  append(turn: JournalTurnInput): Promise<JournalTurn>
  read(since?: string): Promise<readonly JournalTurn[]>
}
