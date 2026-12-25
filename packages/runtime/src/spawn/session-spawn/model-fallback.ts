import { getAuthProfile } from "@agentproto/auth"
import { profileAllowsModelId } from "../../accounts/profile-model-allowlist.js"
import type { RouteSpec } from "../../config/session-config.js"
import { modelApplyMismatch, modelApplyWarning } from "../../model-apply-mismatch.js"
import type { SessionDescriptor } from "../../sessions/contract.js"

/** The part of a session's record that says which model runs, and by which route. */
export type ModelFields = Pick<SessionDescriptor, "model" | "activeModel" | "route" | "modelApplyRejection">

/**
 * Which model a freshly started session is really on. A connect-time
 * model-apply rejection means it is NOT the one that was sent: record the
 * rejection, prefer whatever model the adapter reports, and return a visible
 * warning, instead of letting the record and every usage_snapshot keep claiming
 * the one that was sent. Shared by the direct start and the background
 * (worktree) start, which patches a record made before the harness answered.
 */
export async function startedModelFields(input: {
  session: Parameters<typeof modelApplyMismatch>[0] & { modelApplyRejection?: { requested: string; reason: string } }
  /** The model that was sent: the request, else the manifest's default. */
  sentModel: string | undefined
  /** Nobody asked for `sentModel`, see `RouteAwareLaunchConfig.modelIsDefault`. */
  modelIsDefault: boolean
  route: RouteSpec | undefined
  accessProfileRef: string | undefined
}): Promise<{ fields: ModelFields; warnings: string[] }> {
  const { session, sentModel, route } = input
  const mismatch = modelApplyMismatch({
    ...(session.modelApplyRejection ? { rejection: session.modelApplyRejection } : {}),
    ...(session.availableConfigOptions ? { availableConfigOptions: session.availableConfigOptions } : {}),
  })
  if (!mismatch) return { fields: { ...(sentModel ? { model: sentModel } : {}), ...(route ? { route } : {}) }, warnings: [] }

  const { reportedModel } = mismatch
  const warnings = [modelApplyWarning(mismatch)]
  // The adapter-reported fallback can itself sit outside the attached profile's
  // allow-list (the spawn gate validated the REQUESTED model). Do not silently
  // bill past the contract: surface it as a warning.
  const profile = reportedModel && input.accessProfileRef ? await getAuthProfile(input.accessProfileRef) : undefined
  if (
    reportedModel &&
    profile &&
    !profileAllowsModelId(profile, reportedModel, { ...(route?.gateway ? { route: route.gateway } : {}) })
  ) {
    warnings.push(
      `[model] adapter is running "${reportedModel}", which auth profile ` +
        `"${profile.id}" does not allow; this session may bill outside the profile's curation.`,
    )
  }
  return {
    fields: {
      ...(reportedModel ? { model: reportedModel, activeModel: reportedModel } : {}),
      modelApplyRejection: mismatch.rejection,
      // The route of a default that gave way is not the running model's.
      ...(route && !input.modelIsDefault ? { route } : {}),
    },
    warnings,
  }
}
