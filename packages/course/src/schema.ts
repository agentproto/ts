import { z } from "zod"

/** Strict zod schemas of COURSE.md, the step header, the controls and the example-answer files. */

export const SLUG_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/
export const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/

export const Slug = z.string().max(64).regex(SLUG_RE, "must be a lowercase slug")
export const SemVer = z.string().regex(SEMVER_RE, "must be a semantic version")
/** A course-relative path: `/` separators, no `..`, no absolute path. */
export const CoursePath = z
  .string()
  .min(1)
  .refine((p) => !p.startsWith("/") && !p.includes("\\") && !/(^|\/)\.\.?(\/|$)/.test(p) && !p.includes("//") && !/^[a-zA-Z]:/.test(p), {
    message: "must be a relative path inside the course folder",
  })
export const JsonPointer = z.string().refine((p) => p === "" || p.startsWith("/"), "must be a JSON pointer")

export const Ref = z.strictObject({ file: CoursePath, pointer: JsonPointer })
export type Ref = z.infer<typeof Ref>

// ── Course header (§1.2) ────────────────────────────────────────────────────

export const Variant = z.strictObject({
  id: Slug,
  label: z.string().min(1),
  steps: z.record(Slug, z.enum(["play", "provided", "skip"])).default({}),
})
export const Track = z.strictObject({
  id: Slug,
  label: z.string().min(1),
  agent: z.boolean(),
  shared_card: z.boolean().optional(),
})
export const CourseHeader = z.strictObject({
  schema: z.literal(1),
  id: Slug,
  title: z.string().min(1).max(120),
  version: SemVer,
  locale: z.string().min(2).max(35),
  description: z.string().max(500).optional(),
  layout: z.enum(["card", "panel"]).default("card"),
  variants: z.array(Variant).min(1),
  default_variant: Slug,
  tracks: z.array(Track).min(1).default([{ id: "base", label: "Base", agent: true }]),
  default_track: Slug.optional(),
  lighten_order: z.array(Slug).optional(),
  lighten_never: z.array(Slug).optional(),
  exports: z.array(z.enum(["engine", "project", "web"])).default(["engine", "project"]),
})
export type CourseHeader = z.infer<typeof CourseHeader>

// ── Assertions and controls (§2) ────────────────────────────────────────────

export const ASSERTION_OPS = [
  "eq", "approx", "in", "not_in", "contains", "not_contains", "exists", "absent", "gte", "lte", "len_eq", "len_delta",
] as const
export const PriorRef = z.strictObject({
  prior: z.strictObject({ step: Slug, code_id: Slug, pointer: JsonPointer }),
})
export const Assertion = z.strictObject({
  path: JsonPointer,
  op: z.enum(ASSERTION_OPS),
  value: z.unknown().optional(),
  ref: z.union([Ref, PriorRef]).optional(),
  tolerance: z.number().min(0).optional(),
  tolerance_mode: z.enum(["abs", "rel"]).optional(),
})
export type Assertion = z.infer<typeof Assertion>

const Labelled = z.strictObject({ id: Slug, label: z.string().min(1) })
const controlBase = {
  id: Slug.optional(),
  blocking: z.boolean().default(true),
  /** The required write this control reads (mandatory for `judge`). */
  input: Slug.optional(),
  hints: z.array(z.string().min(1)).optional(),
}

export const ChoiceControl = z.strictObject({
  ...controlBase,
  type: z.literal("choice"),
  options: z.array(Labelled).min(2),
  correct: z.array(Slug).min(1),
  multiple: z.boolean().default(false),
})
export const CardsControl = z.strictObject({
  ...controlBase,
  type: z.literal("cards"),
  items: z.array(Labelled).min(1),
  buckets: z.array(Labelled).min(2),
  expected: z.record(Slug, Slug),
  reveal_wrong: z.enum(["none", "count", "items"]).default("count"),
  item_hints: z.record(Slug, z.string()).optional(),
})
export const NumberControl = z.strictObject({
  ...controlBase,
  type: z.literal("number"),
  expected: z.union([z.number(), Ref]),
  tolerance: z.number().min(0).default(0),
  tolerance_mode: z.enum(["abs", "rel"]).default("abs"),
  unit: z.string().optional(),
})
export const PredictionItem = z.strictObject({
  id: Slug,
  label: z.string().min(1),
  kind: z.enum(["number", "direction"]),
  options: z.array(z.string().min(1)).optional(),
})
export const PredictionControl = z.strictObject({
  ...controlBase,
  type: z.literal("prediction"),
  items: z.array(PredictionItem).min(1),
  reveal: z.string().optional(),
  observed: z
    .strictObject({
      expected: z.union([z.number(), Ref]),
      tolerance: z.number().min(0).default(0),
      tolerance_mode: z.enum(["abs", "rel"]).default("abs"),
    })
    .optional(),
  expected_prediction: z.record(Slug, z.union([z.number(), z.string(), Ref])).optional(),
})
export const StateCodeControl = z.strictObject({
  ...controlBase,
  type: z.literal("state-code"),
  codes: z
    .array(
      z.strictObject({
        id: Slug,
        label: z.string().min(1),
        accepts_steps: z.array(Slug).optional(),
        assertions: z.array(Assertion),
      }),
    )
    .min(1),
})
export const JudgeControl = z.strictObject({
  ...controlBase,
  type: z.literal("judge"),
  input: Slug,
  rubric: z.string().min(1),
  criteria: z.array(z.strictObject({ id: Slug, text: z.string().min(1), hint: z.string().optional() })).min(1),
  expected: z.string().optional(),
})
export const DeclareControl = z.strictObject({ ...controlBase, type: z.literal("declare"), label: z.string().min(1) })
export const HumanControl = z.strictObject({
  ...controlBase,
  type: z.literal("human"),
  label: z.string().min(1),
  validator: z.literal("facilitator").default("facilitator"),
})

export const Control = z.discriminatedUnion("type", [
  ChoiceControl, CardsControl, NumberControl, PredictionControl, StateCodeControl, JudgeControl, DeclareControl, HumanControl,
])
export type Control = z.infer<typeof Control>
export type ControlType = Control["type"]
export const CONTROL_TYPES: ControlType[] = ["choice", "cards", "number", "prediction", "state-code", "judge", "declare", "human"]

// ── Step header (§1.3) ──────────────────────────────────────────────────────

export const ValueField = z.strictObject({
  key: Slug,
  label: z.string().min(1),
  kind: z.enum(["number", "text", "choice"]),
  options: z.array(z.string().min(1)).optional(),
})
export const Write = z.strictObject({
  id: Slug,
  type: z.enum(["text", "values", "drawing"]),
  frame: z.string().optional(),
  required: z.boolean().default(false),
  min_chars: z.number().int().min(1).default(15),
  fields: z.array(ValueField).optional(),
})
export type Write = z.infer<typeof Write>
export const BlockRef = z.strictObject({
  id: Slug,
  file: CoursePath,
  explains: z.boolean().default(false),
  engine_only: z.boolean().default(false),
  emits: z.strictObject({ code_kind: z.enum(["state", "file"]), schema: CoursePath }).optional(),
})
export type BlockRef = z.infer<typeof BlockRef>

export const StepHeader = z.strictObject({
  id: Slug,
  title: z.string().min(1).max(120),
  duration_min: z.number().int().min(1),
  led_by: z.enum(["agent", "facilitator", "speaker"]).default("agent"),
  understands: z.string().max(300).optional(),
  writes: z.array(Write).default([]),
  prompt: z.string().max(8000).nullable().default(null),
  /** Text write that receives the completed prompt inside the card when the host cannot drop a draft. */
  prompt_write: Slug.optional(),
  blocks: z.array(BlockRef).default([]),
  agent_instruction: z.string().optional(),
  agent_instruction_after_write: z.string().optional(),
  agent_instruction_engine_only: z.string().optional(),
  control: z.union([Control, z.array(Control).min(1)]),
  if_stuck: z.string().optional(),
  stuck_after: z.number().int().min(1).default(3),
  recovery: CoursePath.optional(),
})
export type StepHeader = z.infer<typeof StepHeader>

/** The controls of a step as a list. */
export function stepControls(step: StepHeader): Control[] {
  return Array.isArray(step.control) ? step.control : [step.control]
}

// ── Example answers (§6.1) ──────────────────────────────────────────────────

export const ExampleCase = z.strictObject({
  id: Slug,
  kind: z.enum(["good", "bad", "borderline"]),
  writes: z.record(Slug, z.unknown()).optional(),
  input: z.record(z.string(), z.unknown()).optional(),
  judge_fixture: z
    .strictObject({
      verdict: z.enum(["valid", "not_yet", "unsure"]),
      citation: z.string().optional(),
      criteria: z.array(z.strictObject({ id: Slug, met: z.boolean().nullable() })).optional(),
    })
    .optional(),
  expect: z
    .strictObject({
      verdict: z.enum(["passed", "not_yet", "declared"]).optional(),
      any_of: z.array(z.enum(["passed", "not_yet", "declared"])).min(1).optional(),
      /** A `bad` case marked as a write: the write guards must refuse it. */
      write: z.literal("rejected").optional(),
      reason: z.string().optional(),
    })
    .refine((e) => e.verdict !== undefined || e.any_of !== undefined || e.write !== undefined, "expect needs verdict, any_of or write"),
  /** Hints recorded alongside the case; they never change a verdict. */
  events: z.array(z.strictObject({ kind: z.literal("event").optional(), event: z.literal("prompt_inserted"), text: z.string() })).optional(),
  note: z.string().optional(),
})
export type ExampleCase = z.infer<typeof ExampleCase>
export const ExampleFile = z.strictObject({
  step: Slug,
  cases: z.array(ExampleCase).min(1),
})
export type ExampleFile = z.infer<typeof ExampleFile>
