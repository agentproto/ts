import { createHash } from "node:crypto"
import { CourseError } from "./errors.js"
import { evaluateControls, type ControlContext, type Verdict } from "./controls.js"
import type { Judge, JudgeResult } from "./judge.js"
import { readBlockSchema } from "./lint.js"
import { readExamples, type Issue, type LoadedCourse, type LoadedStep } from "./load.js"
import { decodeStateCode, encodeStateCode, type EmittingBlock } from "./state-code.js"
import { stepControls, type ExampleCase } from "./schema.js"
import { checkWrite, writeAsText } from "./writes.js"

/** Replays the authored example answers against the real control engine (§6). */

export interface CaseOutcome {
  id: string
  kind: ExampleCase["kind"]
  status: "ok" | "fail" | "skipped"
  verdict?: Verdict
  detail?: string
}
export interface StepReplay {
  step: string
  cases: CaseOutcome[]
  /** Judge steps only: how many replayed cases agreed. */
  judge?: { source: "injected" | "fixture" | "none"; agreed: number; total: number }
}
export interface ReplayOptions {
  judge?: Judge
  requireJudge?: boolean
  /** Minimum judge cases: good, bad, borderline (default 3, 3, 2). */
  minJudgeCases?: [number, number, number]
}

const DEFAULT_MIN_JUDGE: [number, number, number] = [3, 3, 2]

function allowedVerdicts(kind: ExampleCase["kind"], declaredOnly: boolean): Verdict[] {
  if (declaredOnly) return ["declared"]
  return kind === "good" ? ["passed"] : kind === "bad" ? ["not_yet"] : ["not_yet", "declared"]
}

/** Every `codes` object found anywhere in an input (single control or keyed by control id). */
function codeSlots(input: unknown): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = []
  const walk = (v: unknown) => {
    if (v === null || typeof v !== "object") return
    for (const [k, x] of Object.entries(v)) {
      if (k === "codes" && x !== null && typeof x === "object" && !Array.isArray(x)) out.push(x as Record<string, unknown>)
      else walk(x)
    }
  }
  walk(input)
  return out
}

/** Replaces `{d_literal: {...}}` entries by real codes, using the package's own encoder. Returns a copy. */
function materialize(input: unknown, courseId: string, step: LoadedStep, blocks: EmittingBlock[], caseId: string): unknown {
  const copy = structuredClone(input ?? {})
  for (const slots of codeSlots(copy)) {
    for (const [slot, v] of Object.entries(slots)) {
      if (v === null || typeof v !== "object" || !("d_literal" in v)) continue
      const o = v as { d_literal: Record<string, unknown>; b?: string; s?: string; n?: string; c?: string; t?: number }
      const block = blocks[0]
      const nonce = createHash("sha256").update(`${step.header.id}:${caseId}:${slot}`).digest("hex").slice(0, 16)
      slots[slot] = encodeStateCode({
        v: 1,
        c: o.c ?? courseId,
        b: o.b ?? `${block?.id ?? "block"}@1`,
        s: o.s ?? step.header.id,
        k: block?.kind ?? "state",
        n: o.n ?? nonce,
        t: o.t ?? 0,
        d: o.d_literal,
      })
    }
  }
  return copy
}

export async function replayExamples(course: LoadedCourse, opts: ReplayOptions = {}): Promise<{ steps: StepReplay[]; issues: Issue[] }> {
  const issues: Issue[] = []
  const replays: StepReplay[] = []
  const [minGood, minBad, minBorder] = opts.minJudgeCases ?? DEFAULT_MIN_JUDGE
  const blocksFor = (stepIds: string[]): EmittingBlock[] => {
    const out: EmittingBlock[] = []
    for (const s of course.steps.filter((x) => stepIds.includes(x.header.id))) {
      for (const b of s.header.blocks) {
        if (!b.emits) continue
        out.push({ id: b.id, kind: b.emits.code_kind, schema: readBlockSchema(course, b.emits.schema) })
      }
    }
    return out
  }
  const priorCache = new Map<string, Record<string, unknown> | undefined>()
  const priorCode = (stepId: string, codeId: string): Record<string, unknown> | undefined => {
    const key = `${stepId}/${codeId}`
    if (priorCache.has(key)) return priorCache.get(key)
    priorCache.set(key, undefined)
    const step = course.steps.find((s) => s.header.id === stepId)
    const good = step ? readExamples(course, stepId).file?.cases.find((c) => c.kind === "good") : undefined
    let d: Record<string, unknown> | undefined
    if (step && good) {
      const input = materialize(good.input, course.header.id, step, blocksFor([stepId]), good.id)
      for (const slots of codeSlots(input)) {
        const raw = slots[codeId]
        const dec = typeof raw === "string" ? decodeStateCode(raw) : undefined
        if (dec?.ok) d = dec.payload.d
      }
    }
    priorCache.set(key, d)
    return d
  }

  for (const step of course.steps) {
    const h = step.header
    const controls = stepControls(h)
    const blocking = controls.filter((c) => c.blocking)
    const rel = `exemples-reponses/${h.id}.yaml`
    const err = (message: string) => issues.push({ severity: "error", code: "examples", where: rel, message })
    if (blocking.length === 0) continue
    const declaredOnly = blocking.every((c) => c.type === "declare" || c.type === "human")
    const hasJudge = controls.some((c) => c.type === "judge")
    const { file, issues: fileIssues } = readExamples(course, h.id)
    issues.push(...fileIssues)
    if (!file) {
      if (fileIssues.length === 0) issues.push({ severity: "error", code: "R4", where: `etapes (${h.id})`, message: `${rel} is missing (a blocking control needs example answers)` })
      continue
    }

    const goods = file.cases.filter((c) => c.kind === "good")
    const bads = file.cases.filter((c) => c.kind === "bad")
    const borders = file.cases.filter((c) => c.kind === "borderline")
    if (goods.length < (hasJudge ? minGood : 1)) err(`needs at least ${hasJudge ? minGood : 1} good case(s)`)
    if (!declaredOnly && bads.length < (hasJudge ? minBad : 1)) err(`needs at least ${hasJudge ? minBad : 1} bad case(s)`)
    if (hasJudge && borders.length < minBorder) err(`needs at least ${minBorder} borderline case(s)`)

    const writeTexts = (writeId: string, except?: string) =>
      goods.filter((g) => g.id !== except && g.writes?.[writeId] !== undefined).map((g) => writeAsText(g.writes![writeId]))
    const emitting = blocksFor([h.id, ...controls.flatMap((c) => (c.type === "state-code" ? c.codes.flatMap((s) => s.accepts_steps ?? []) : []))])
    const replay: StepReplay = { step: h.id, cases: [] }
    let judgeSource: "injected" | "fixture" | "none" = "none"
    let agreed = 0
    let judged = 0

    for (const c of file.cases) {
      const outcome: CaseOutcome = { id: c.id, kind: c.kind, status: "ok" }
      replay.cases.push(outcome)
      const fail = (detail: string) => {
        outcome.status = "fail"
        outcome.detail = detail
        err(`case "${c.id}": ${detail}`)
      }
      // The case's own expectation must match what its kind allows.
      const allowed = allowedVerdicts(c.kind, declaredOnly)
      const claimed = c.expect.verdict ? [c.expect.verdict] : (c.expect.any_of ?? [])
      if (claimed.some((v) => !allowed.includes(v))) {
        fail(`a ${c.kind} case must expect ${allowed.join(" or ")}`)
        continue
      }

      // Write guards
      let writesRejected: string | undefined
      for (const [id, value] of Object.entries(c.writes ?? {})) {
        const w = h.writes.find((x) => x.id === id)
        if (!w) {
          fail(`writes names unknown write "${id}"`)
          break
        }
        const res = checkWrite(w, value, { examples: writeTexts(id, c.id) })
        if (!res.accepted) {
          writesRejected = res.reason
          break
        }
      }
      if (outcome.status === "fail") continue
      if (c.expect.write === "rejected") {
        if (writesRejected === undefined) fail("the write guards should have refused this write")
        else if (c.expect.reason !== undefined && c.expect.reason !== writesRejected) fail(`write refused as "${writesRejected}", expected "${c.expect.reason}"`)
        continue
      }
      if (writesRejected !== undefined) {
        fail(`write refused by the guards (${writesRejected})`)
        continue
      }
      const missing = h.writes.filter((w) => w.required && c.writes?.[w.id] === undefined)
      if (missing.length > 0) {
        fail(`missing required write(s): ${missing.map((w) => w.id).join(", ")}`)
        continue
      }

      // Judge availability
      let judge: Judge | undefined = opts.judge
      let source: "injected" | "fixture" = "injected"
      if (hasJudge && !judge) {
        if (c.judge_fixture) {
          const fixture = c.judge_fixture as JudgeResult
          judge = { judge: async () => fixture }
          source = "fixture"
        } else {
          outcome.status = "skipped"
          outcome.detail = "juge non branché (no judge and no judge_fixture)"
          if (opts.requireJudge) err(`case "${c.id}": skipped (a judge is required)`)
          continue
        }
      }
      if (hasJudge) judgeSource = judgeSource === "injected" ? "injected" : source

      const ctx: ControlContext = {
        courseId: course.header.id,
        stepId: h.id,
        attempts: 0,
        locale: course.header.locale,
        resolveRef: (r) => course.resolveRef(r),
        blocks: emitting,
        priorCode,
        acceptedNonces: new Map(),
        writtenText: (id) => (c.writes?.[id] === undefined ? undefined : writeAsText(c.writes[id])),
        ...(judge ? { judge } : {}),
      }
      try {
        const result = await evaluateControls(h.control, materialize(c.input, course.header.id, step, emitting, c.id), ctx)
        outcome.verdict = result.verdict
        const want = c.expect.verdict ? [c.expect.verdict] : (c.expect.any_of ?? [])
        if (hasJudge) judged++
        if (!want.includes(result.verdict)) {
          fail(`got ${result.verdict}, expected ${want.join(" or ")}${result.diagnostics ? ` (${result.diagnostics.join("; ")})` : ""}`)
          continue
        }
        const reason = result.reason
        if (c.expect.reason !== undefined && reason !== c.expect.reason) {
          fail(`got reason ${reason}, expected ${c.expect.reason}`)
          continue
        }
        if (declaredOnly && c.kind === "good") {
          const wantReason = blocking.every((x) => x.type === "declare") ? "self_declared" : blocking.every((x) => x.type === "human") ? "human_pending" : undefined
          if (wantReason && reason !== wantReason) {
            fail(`got reason ${reason}, expected ${wantReason}`)
            continue
          }
        }
        if (hasJudge) agreed++
      } catch (e) {
        if (!(e instanceof CourseError)) throw e
        if (hasJudge) judged++
        fail(`${e.code}: ${e.message}`)
      }
    }
    if (hasJudge) replay.judge = { source: judgeSource, agreed, total: judged }
    replays.push(replay)
  }
  return { steps: replays, issues }
}
