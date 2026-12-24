import type { AppSetupPromptStep } from "@agentproto/app"
import { captureAnswer, recordedAnswer } from "./answer.js"
import type { KindCtx, KindResult, StepKind } from "./types.js"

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

/**
 * `prompt` of `type: secret`: the value is typed in a page the daemon serves
 * and goes straight to the declared slot. It is never an answer, never a tool
 * argument, never recorded: the engine only learns whether the slot is filled.
 */
async function runSecret(ctx: KindCtx<AppSetupPromptStep>): Promise<KindResult> {
  const slug = ctx.step.persist?.secret_slug
  const field = ctx.deps.protectedField
  if (slug === undefined || !field) return { status: "failed", code: "setup_unsupported_step", message: "a secret prompt is not supported by this host." }
  if (ctx.input.answers?.[ctx.step.id] !== undefined) {
    return {
      status: "failed",
      code: "setup_failed",
      message: `step '${ctx.step.id}' is a secret: it is never accepted as an answer. Type it in the page the host serves (see needs.url).`,
    }
  }
  const url = field.pageUrl(ctx.appId, ctx.step.id)
  return {
    status: "pending",
    reason: "waiting for the value to be typed in the host page",
    needs: { type: "protected", prompt: ctx.step.prompt, url },
  }
}

/** `prompt`: text, select or boolean, or a host-served secret field. */
export const promptKind: StepKind<AppSetupPromptStep> = {
  async probe(ctx) {
    if (ctx.step.type === "secret") {
      const slug = ctx.step.persist?.secret_slug
      return slug !== undefined && ctx.deps.protectedField && (await ctx.deps.protectedField.isStored(slug)) ? {} : null
    }
    return recordedAnswer(ctx, validator(ctx.step).valid)
  },
  async run(ctx) {
    if (ctx.step.type === "secret") return runSecret(ctx)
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
