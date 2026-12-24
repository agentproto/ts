import type { AppSetupExternalStep } from "@agentproto/app"
import type { StepKind } from "./types.js"

/**
 * `external`: the user acts at an `https` URL and confirms. The engine never
 * opens the URL itself (the daemon is headless); it reports the full URL
 * and waits for `answers[<id>] = true`. Headless, it stays pending.
 */
export const externalKind: StepKind<AppSetupExternalStep> = {
  async run(ctx) {
    const given = ctx.input.answers?.[ctx.step.id]
    const confirmed = given === "true" ? true : given
    if (confirmed === true) {
      return {
        status: "done",
        answer: true,
        ...(ctx.step.persist?.answer !== undefined ? { persistedTo: `answers.${ctx.step.persist.answer}` } : {}),
      }
    }
    if (confirmed !== undefined) {
      return { status: "failed", code: "setup_failed", message: `answer for step '${ctx.step.id}' must be true to confirm.` }
    }
    return {
      status: "pending",
      reason: "waiting for the user to act at the URL and confirm",
      needs: { type: "confirm", url: ctx.step.url, ...(ctx.step.title !== undefined ? { prompt: ctx.step.title } : {}) },
    }
  },
}
