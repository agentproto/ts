import type { AppSetupChoiceStep } from "@agentproto/app"
import { captureAnswer, recordedAnswer } from "./answer.js"
import type { StepKind } from "./types.js"

const validFor = (step: AppSetupChoiceStep) => (v: unknown) =>
  typeof v === "string" && step.options.some(o => o.value === v)

/** `choice`: exactly one of a closed set; `yes` applies the default. */
export const choiceKind: StepKind<AppSetupChoiceStep> = {
  async probe(ctx) {
    return recordedAnswer(ctx, validFor(ctx.step))
  },
  async run(ctx) {
    return captureAnswer(ctx, {
      prompt: ctx.step.prompt,
      valid: validFor(ctx.step),
      expected: `one of ${ctx.step.options.map(o => o.value).join(", ")}`,
      options: ctx.step.options,
      default: ctx.step.default,
    })
  },
}
