import type { AppSetupOption } from "@agentproto/app"
import type { KindCtx, KindResult } from "./types.js"
import type { SetupNeeds } from "../types.js"

/**
 * Shared by `prompt` (non-secret) and `choice`: take an injected answer, else
 * (headless `yes`) the default, else report what a surface must collect.
 * Never prompts and never invents a value.
 */
export function captureAnswer(
  ctx: KindCtx,
  spec: {
    prompt: string
    valid: (value: unknown) => boolean
    expected: string
    options?: readonly AppSetupOption[]
    default?: unknown
  },
): KindResult {
  const { step, input } = ctx
  const given = input.answers?.[step.id]
  // The CLI sends every value as a string: "true"/"false" count as booleans where a boolean is expected.
  const asBool = given === "true" ? true : given === "false" ? false : undefined
  const injected = typeof given === "string" && !spec.valid(given) && asBool !== undefined && spec.valid(asBool) ? asBool : given
  if (injected !== undefined) {
    if (!spec.valid(injected)) {
      return { status: "failed", code: "setup_failed", message: `answer for step '${step.id}' is not valid: expected ${spec.expected}.` }
    }
    return { status: "done", answer: injected }
  }
  if (input.yes === true && spec.default !== undefined) {
    if (!spec.valid(spec.default)) {
      return { status: "failed", code: "setup_failed", message: `the default of step '${step.id}' is not valid: expected ${spec.expected}.` }
    }
    return { status: "done", answer: spec.default }
  }
  const needs: SetupNeeds = {
    type: "answer",
    prompt: spec.prompt,
    ...(spec.options ? { options: spec.options.map(o => ({ value: o.value, label: o.label })) } : {}),
    ...(spec.default !== undefined ? { default: spec.default } : {}),
  }
  return { status: "pending", reason: "waiting for an answer", needs }
}

/** Probe shared by `prompt` and `choice`: an already recorded, still valid answer. */
export function recordedAnswer(ctx: KindCtx, valid: (value: unknown) => boolean): { answer: unknown } | null {
  return ctx.current !== undefined && valid(ctx.current) ? { answer: ctx.current } : null
}
