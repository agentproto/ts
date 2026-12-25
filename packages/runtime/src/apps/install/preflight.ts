import type { PlanStep } from "./dependency-plan.js"

/**
 * A reason an app of a plan may not be installed. `code` is an open string:
 * whoever registers a check picks the codes it refuses with. `reason` is shown
 * to the person asking, so a check must never put a secret, a right's content
 * or a buyer's identity in it.
 */
export interface InstallRefusal {
  readonly appId: string
  readonly code: string
  readonly reason: string
}

export interface InstallPreflightContext {
  /** `plan` when the plan is computed, `apply` right before it is executed. */
  readonly phase: "plan" | "apply"
}

/**
 * A check over the whole list of apps to install, run before anything is
 * written. Each step carries its resolved catalog entry (`license` included),
 * its version and the catalog it comes from, passed on as found.
 */
export type InstallPreflightCheck = (
  steps: readonly PlanStep[],
  ctx: InstallPreflightContext,
) => Promise<readonly InstallRefusal[]>

/**
 * Run every check and collect all refusals, not only the first. A check that
 * throws counts as a refusal of the requested app (the last step) with code
 * `preflight-error`: the install fails closed. The error text is not copied
 * into the reason, since it could carry what the check was looking at.
 */
export async function runInstallPreflight(
  steps: readonly PlanStep[],
  checks: readonly InstallPreflightCheck[],
  ctx: InstallPreflightContext,
): Promise<InstallRefusal[]> {
  const refusals: InstallRefusal[] = []
  for (const check of checks) {
    try {
      refusals.push(...(await check(steps, ctx)))
    } catch {
      refusals.push({
        appId: steps[steps.length - 1]?.appId ?? "",
        code: "preflight-error",
        reason: "A check made before installing could not be completed.",
      })
    }
  }
  return refusals
}
