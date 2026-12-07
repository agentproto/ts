import { z } from "zod"
import { CourseError } from "./errors.js"
import { pickHint } from "./hints.js"
import { DEFAULT_JUDGE_TIMEOUT_MS, resolveJudgeResult, type Judge } from "./judge.js"
import type { Control, Ref } from "./schema.js"
import { evaluateAssertion, verifyStateCode, type EmittingBlock } from "./state-code.js"

/** Programmatic controls (§2.2 to §2.6) and the judge glue. Every function compares; none knows the domain. */

export type Verdict = "passed" | "not_yet" | "declared"

export interface ControlResult {
  verdict: Verdict
  reason?: "ok" | "frozen" | "self_declared" | "unsure" | "unreadable_code" | "judge_unavailable" | "human_pending"
  /** The author's hint (never judge text), only on `not_yet`. */
  hint?: string
  /** Set when a `declared` verdict must raise a signal. */
  signal?: "unsure" | "unreadable_code" | "judge_unavailable" | "human_pending"
  /** False for refusals that are not attempts (a code that cannot be read, a prediction just frozen). */
  countsAttempt: boolean
  /** What a refusal may show: `cards.reveal_wrong`. */
  reveal?: { wrong_count?: number; wrong_items?: string[]; item_hints?: Record<string, string> }
  /** `prediction`: set when the learner has just frozen a prediction. */
  frozen?: Record<string, number | string>
  prediction_match?: boolean
  /** Author-side detail for `course validate`; never send it to a learner. */
  diagnostics?: string[]
}

export interface ControlContext {
  courseId: string
  stepId: string
  /** Refusals so far on this step. */
  attempts: number
  locale?: string
  resolveRef(ref: Ref): unknown
  /** Blocks of the step (and of the steps its codes accept) that emit codes. */
  blocks: EmittingBlock[]
  /** `d` of a code accepted earlier for another step. */
  priorCode(step: string, codeId: string): Record<string, unknown> | undefined
  /** Nonces already accepted on this step, mapped to the code slot that carried them. Mutated. */
  acceptedNonces: Map<string, string>
  /** Latest accepted `original` text of a write, as the judge sees it. */
  writtenText(writeId: string): string | undefined
  judge?: Judge
  /** Prediction frozen earlier for this control, if any. */
  frozen?: Record<string, number | string>
}

const invalid = (msg: string) => new CourseError("invalid_input", msg)
function parse<S extends z.ZodType>(schema: S, input: unknown, what: string): z.infer<S> {
  const r = schema.safeParse(input)
  if (!r.success) throw invalid(`${what}: ${r.error.issues.map((i) => `${i.path.join(".") || "input"} ${i.message}`).join("; ")}`)
  return r.data
}
const refused = (control: Control, ctx: ControlContext, extra: Partial<ControlResult> = {}): ControlResult => ({
  verdict: "not_yet",
  reason: "ok",
  hint: pickHint(control.hints, ctx.attempts),
  countsAttempt: true,
  ...extra,
})
const ok = (extra: Partial<ControlResult> = {}): ControlResult => ({ verdict: "passed", reason: "ok", countsAttempt: false, ...extra })

/** `12,5` and `12.5` accepted; spaces (including thin ones) ignored; anything ambiguous or non numeric is `invalid_input`. */
export function parseNumber(value: unknown): number {
  if (typeof value === "number") {
    if (Number.isFinite(value)) return value
    throw invalid("not a finite number")
  }
  if (typeof value !== "string") throw invalid("a number or a string is expected")
  const s = value.replace(/[\s  ]/g, "")
  if (!/^[+-]?\d+(?:[.,]\d+)?$/.test(s)) throw invalid("not a number")
  return Number(s.replace(",", "."))
}

function refNumber(v: number | Ref, ctx: ControlContext): number {
  const raw = typeof v === "number" ? v : ctx.resolveRef(v)
  try {
    return parseNumber(raw)
  } catch {
    throw new CourseError("invalid_course", "a reference value is not a number")
  }
}
const within = (x: number, e: number, tol: number, mode: "abs" | "rel") => Math.abs(x - e) <= (mode === "rel" ? tol * Math.abs(e) : tol)

function checkChoice(c: Extract<Control, { type: "choice" }>, input: unknown, ctx: ControlContext): ControlResult {
  const { selected } = parse(z.object({ selected: z.array(z.string()) }), input, "choice")
  const known = new Set(c.options.map((o) => o.id))
  for (const id of selected) if (!known.has(id)) throw invalid(`unknown option "${id}"`)
  const got = new Set(selected)
  const want = new Set(c.correct)
  return got.size === want.size && [...want].every((id) => got.has(id)) ? ok() : refused(c, ctx)
}

function checkCards(c: Extract<Control, { type: "cards" }>, input: unknown, ctx: ControlContext): ControlResult {
  const { placement } = parse(z.object({ placement: z.record(z.string(), z.string()) }), input, "cards")
  const items = c.items.map((i) => i.id)
  const buckets = new Set(c.buckets.map((b) => b.id))
  for (const id of items) if (!(id in placement)) throw invalid(`item "${id}" is not placed`)
  for (const [id, bucket] of Object.entries(placement)) {
    if (!items.includes(id)) throw invalid(`unknown item "${id}"`)
    if (!buckets.has(bucket)) throw invalid(`unknown bucket "${bucket}"`)
  }
  const wrong = items.filter((id) => placement[id] !== c.expected[id])
  if (wrong.length === 0) return ok()
  const reveal: ControlResult["reveal"] =
    c.reveal_wrong === "count"
      ? { wrong_count: wrong.length }
      : c.reveal_wrong === "items"
        ? {
            wrong_items: wrong,
            ...(c.item_hints ? { item_hints: Object.fromEntries(wrong.filter((id) => c.item_hints![id] !== undefined).map((id) => [id, c.item_hints![id]!])) } : {}),
          }
        : undefined
  return refused(c, ctx, reveal ? { reveal } : {})
}

function checkNumber(c: Extract<Control, { type: "number" }>, input: unknown, ctx: ControlContext): ControlResult {
  const { value } = parse(z.object({ value: z.union([z.number(), z.string()]) }), input, "number")
  const x = parseNumber(value)
  return within(x, refNumber(c.expected, ctx), c.tolerance, c.tolerance_mode) ? ok() : refused(c, ctx)
}

function checkPrediction(c: Extract<Control, { type: "prediction" }>, input: unknown, ctx: ControlContext): ControlResult {
  const body = parse(
    z.object({ prediction: z.record(z.string(), z.union([z.number(), z.string()])).optional(), observed: z.union([z.number(), z.string()]).optional() }),
    input,
    "prediction",
  )
  if (body.prediction === undefined && body.observed === undefined) throw invalid("a prediction or an observed value is expected")
  let frozen = ctx.frozen
  let justFrozen: Record<string, number | string> | undefined
  if (body.prediction !== undefined) {
    if (frozen) throw new CourseError("prediction_frozen", "the prediction is already frozen")
    const norm: Record<string, number | string> = {}
    for (const item of c.items) {
      const v = body.prediction[item.id]
      if (v === undefined) throw invalid(`item "${item.id}" has no prediction`)
      if (item.kind === "number") norm[item.id] = parseNumber(v)
      else {
        if (typeof v !== "string" || (item.options && !item.options.includes(v))) throw invalid(`item "${item.id}" has an unknown direction`)
        norm[item.id] = v
      }
    }
    for (const id of Object.keys(body.prediction)) if (!c.items.some((i) => i.id === id)) throw invalid(`unknown item "${id}"`)
    frozen = justFrozen = norm
  }
  if (body.observed === undefined) {
    if (!c.observed) return ok({ frozen: justFrozen })
    return { verdict: "not_yet", reason: "frozen", countsAttempt: false, frozen: justFrozen }
  }
  if (!c.observed) throw invalid("this prediction expects no observed value")
  if (!frozen) throw new CourseError("prediction_not_frozen", "freeze the prediction before observing")
  const o = parseNumber(body.observed)
  const passed = within(o, refNumber(c.observed.expected, ctx), c.observed.tolerance, c.observed.tolerance_mode)
  let match: boolean | undefined
  if (c.expected_prediction) {
    match = c.items.every((item) => {
      const exp = c.expected_prediction![item.id]
      if (exp === undefined) return true
      const got = frozen![item.id]!
      if (item.kind === "direction") return got === (typeof exp === "object" ? ctx.resolveRef(exp) : exp)
      return within(Number(got), refNumber(exp as number | Ref, ctx), c.observed!.tolerance, c.observed!.tolerance_mode)
    })
  }
  // A prediction that differs from the result never blocks: only `observed` does.
  const base = passed ? ok({ frozen: justFrozen }) : refused(c, ctx, { frozen: justFrozen })
  return match === undefined ? base : { ...base, prediction_match: match }
}

function checkStateCode(c: Extract<Control, { type: "state-code" }>, input: unknown, ctx: ControlContext): ControlResult {
  const { codes } = parse(z.object({ codes: z.record(z.string(), z.string()) }), input, "state-code")
  for (const id of Object.keys(codes)) if (!c.codes.some((s) => s.id === id)) throw invalid(`unknown code slot "${id}"`)
  for (const slot of c.codes) if (!(slot.id in codes)) throw invalid(`code slot "${slot.id}" is missing`)

  const diagnostics: string[] = []
  const decoded: { slot: (typeof c.codes)[number]; d: Record<string, unknown>; n: string }[] = []
  for (const slot of c.codes) {
    const r = verifyStateCode(codes[slot.id]!, { courseId: ctx.courseId, acceptedSteps: slot.accepts_steps ?? [ctx.stepId], blocks: ctx.blocks })
    if (!r.ok) {
      return { verdict: "declared", reason: "unreadable_code", signal: "unreadable_code", countsAttempt: false, diagnostics: [`${slot.id}: ${r.failure}`] }
    }
    decoded.push({ slot, d: r.payload.d, n: r.payload.n })
  }
  // Two different slots must carry two different emissions.
  const seen = new Map(ctx.acceptedNonces)
  for (const { slot, n } of decoded) {
    const owner = seen.get(n)
    if (owner !== undefined && owner !== slot.id) return refused(c, ctx, { diagnostics: [`${slot.id}: nonce already used by ${owner}`] })
    seen.set(n, slot.id)
  }
  for (const { slot, d } of decoded) {
    for (const a of slot.assertions) {
      const why = evaluateAssertion(a, d, { resolveRef: ctx.resolveRef, priorCode: ctx.priorCode })
      if (why) diagnostics.push(`${slot.id} ${why}`)
    }
  }
  if (diagnostics.length > 0) return refused(c, ctx, { diagnostics })
  for (const [n, id] of seen) ctx.acceptedNonces.set(n, id)
  return ok()
}

async function checkJudge(c: Extract<Control, { type: "judge" }>, ctx: ControlContext): Promise<ControlResult> {
  const text = ctx.writtenText(c.input)
  const unavailable = (): ControlResult => ({ ...resolveJudgeResult(c, "", null, ctx.attempts), countsAttempt: false })
  if (text === undefined || !ctx.judge) return unavailable()
  const controller = new AbortController()
  const timeout = DEFAULT_JUDGE_TIMEOUT_MS
  const timer = setTimeout(() => controller.abort(), timeout)
  try {
    const result = await Promise.race([
      ctx.judge.judge(
        {
          rubric: c.rubric,
          criteria: c.criteria.map(({ id, text: t }) => ({ id, text: t })),
          ...(c.expected !== undefined ? { expected: c.expected } : {}),
          input: text,
          locale: ctx.locale ?? "en",
          timeout_ms: timeout,
        },
        controller.signal,
      ),
      new Promise<never>((_, reject) => controller.signal.addEventListener("abort", () => reject(new Error("judge timeout")))),
    ])
    const out = resolveJudgeResult(c, text, { result }, ctx.attempts)
    return { ...out, countsAttempt: out.verdict === "not_yet" }
  } catch (error) {
    return { ...resolveJudgeResult(c, text, { error }, ctx.attempts), countsAttempt: false }
  } finally {
    clearTimeout(timer)
  }
}

/** Runs one control. `input` has the shape of §2.1 (ignored for `judge`, `human`; `{declared:true}` for `declare`). */
export async function evaluateControl(control: Control, input: unknown, ctx: ControlContext): Promise<ControlResult> {
  switch (control.type) {
    case "choice": return checkChoice(control, input, ctx)
    case "cards": return checkCards(control, input, ctx)
    case "number": return checkNumber(control, input, ctx)
    case "prediction": return checkPrediction(control, input, ctx)
    case "state-code": return checkStateCode(control, input, ctx)
    case "judge": return checkJudge(control, ctx)
    case "declare": {
      parse(z.object({ declared: z.literal(true) }), input, "declare")
      return { verdict: "declared", reason: "self_declared", countsAttempt: false }
    }
    case "human":
      return { verdict: "declared", reason: "human_pending", signal: "human_pending", countsAttempt: false }
  }
}

export interface StepVerdict extends ControlResult {
  controls: { id?: string; type: Control["type"]; blocking: boolean; verdict: Verdict; reason?: ControlResult["reason"] }[]
}

/**
 * Evaluates all controls of a step. With several controls the input is `{ "<control-id>": {…} }`.
 * Passed when every blocking control passed; `not_yet` as soon as one blocking control is (the hint is the first
 * one's); otherwise `declared`. Non-blocking controls are reported only.
 */
export async function evaluateControls(
  control: Control | Control[],
  input: unknown,
  ctx: ControlContext,
  frozen: Record<string, Record<string, number | string>> = {},
): Promise<StepVerdict> {
  const list = Array.isArray(control) ? control : [control]
  const results: { c: Control; r: ControlResult }[] = []
  for (const c of list) {
    const key = c.id ?? ""
    let sub: unknown = input
    if (Array.isArray(control)) {
      sub = input !== null && typeof input === "object" ? (input as Record<string, unknown>)[key] : undefined
      if (sub === undefined && !c.blocking) continue
    }
    if (sub === undefined && c.type !== "judge" && c.type !== "human") throw invalid(`no input for control "${key}"`)
    results.push({ c, r: await evaluateControl(c, sub ?? {}, { ...ctx, frozen: frozen[key] ?? ctx.frozen }) })
  }
  const blocking = results.filter((x) => x.c.blocking)
  const firstRefused = blocking.find((x) => x.r.verdict === "not_yet")
  const declared = blocking.find((x) => x.r.verdict === "declared")
  const lead = firstRefused ?? declared ?? blocking[0] ?? results[0]
  const summary = results.map(({ c, r }) => ({ ...(c.id ? { id: c.id } : {}), type: c.type, blocking: c.blocking, verdict: r.verdict, ...(r.reason ? { reason: r.reason } : {}) }))
  const base: StepVerdict = firstRefused
    ? { ...firstRefused.r, controls: summary }
    : declared
      ? { ...declared.r, controls: summary }
      : { verdict: "passed", reason: "ok", countsAttempt: false, ...(lead && lead.r.frozen ? { frozen: lead.r.frozen } : {}), controls: summary }
  const match = results.find((x) => x.r.prediction_match !== undefined)?.r.prediction_match
  return match === undefined ? base : { ...base, prediction_match: match }
}

/** Fields of a control that a learner or a model never sees. */
export const HIDDEN_KEYS = ["expected", "correct", "assertions", "rubric", "criteria", "expected_prediction", "observed", "hints", "item_hints", "reveal", "agent_instruction_after_write"] as const

/** The visible part of a control: options, items, labels, never an expected value. */
export function controlUi(c: Control): { type: Control["type"]; blocking: boolean; id?: string; ui: Record<string, unknown> } {
  const head = { type: c.type, blocking: c.blocking, ...(c.id ? { id: c.id } : {}) }
  switch (c.type) {
    case "choice": return { ...head, ui: { options: c.options, multiple: c.multiple } }
    case "cards": return { ...head, ui: { items: c.items, buckets: c.buckets } }
    case "number": return { ...head, ui: c.unit ? { unit: c.unit } : {} }
    case "prediction": return { ...head, ui: { items: c.items } }
    case "state-code": return { ...head, ui: { codes: c.codes.map(({ id, label }) => ({ id, label })) } }
    case "judge": return { ...head, ui: { input: c.input } }
    case "declare":
    case "human": return { ...head, ui: { label: c.label } }
  }
}
