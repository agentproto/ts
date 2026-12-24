import type { AppSetupAuthProfileStep } from "@agentproto/app"
import type { KindCtx, StepKind } from "./types.js"

async function enabledCount(ctx: KindCtx<AppSetupAuthProfileStep>): Promise<number | undefined> {
  if (!ctx.deps.listAuthProfiles) return undefined
  return (await ctx.deps.listAuthProfiles()).filter(p => p.disabled !== true).length
}

/**
 * `auth-profile`: complete when the host store holds at least `min` enabled
 * profiles. The step records no secret; the profile store owns the credential.
 * The live probe is the check itself, so a lost ledger converges.
 */
export const authProfileKind: StepKind<AppSetupAuthProfileStep> = {
  async probe(ctx) {
    const n = await enabledCount(ctx)
    return n !== undefined && n >= (ctx.step.min ?? 1) ? {} : null
  },
  async run(ctx) {
    const min = ctx.step.min ?? 1
    const n = await enabledCount(ctx)
    if (n === undefined) {
      return { status: "failed", code: "setup_failed", message: "the host cannot read its auth profile store." }
    }
    if (n >= min) return { status: "done" }
    return {
      status: "pending",
      reason: `${n} of ${min} enabled auth profile(s); import or create one (auth_discover_credentials, auth_profile_import, auth_profile_create)`,
    }
  },
}
