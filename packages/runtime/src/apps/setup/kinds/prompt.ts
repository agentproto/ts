import type { AppSetupPromptStep } from "@agentproto/app"
import { captureAnswer, recordedAnswer } from "./answer.js"
import type { StepKind } from "./types.js"

function validator(step: AppSetupPromptStep): { valid: (v: unknown) => boolean; expected: string } {
  const type = step.type ?? "text"
  if (type === "boolean") return { valid: v => typeof v === "boolean", expected: "a boolean" }
  if (type === "select") {
    const values = (step.options ?? []).map(o => o.value)
    return {
      valid: v => typeof v === "string" && (values.length === 0 || values.includes(v)),
      expected: values.length > 0 ? `one of ${values.join(", ")}` : "a string",
    }
  }
  return { valid: v => typeof v === "string", expected: "a string" }
}

/** `prompt` without a secret: text, select or boolean. A secret prompt is not handled here. */
export const promptKind: StepKind<AppSetupPromptStep> = {
  async probe(ctx) {
    return recordedAnswer(ctx, validator(ctx.step).valid)
  },
  async run(ctx) {
    const { valid, expected } = validator(ctx.step)
    return captureAnswer(ctx, {
      prompt: ctx.step.prompt,
      valid,
      expected,
      ...(ctx.step.options ? { options: ctx.step.options } : {}),
      default: ctx.step.default,
    })
  },
}
