import { getAuthProfile } from "@agentproto/auth"
import { profileAllowsModelId } from "../../accounts/profile-model-allowlist.js"
import type { RouteSpec } from "../../config/session-config.js"
import { resetContextWindowForModel } from "../../context-window.js"
import { MODEL_WARNING_PREFIX, modelApplyMismatch, modelApplyWarning } from "../../model-apply-mismatch.js"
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
      `${MODEL_WARNING_PREFIX}adapter is running "${reportedModel}", which auth profile ` +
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

/**
 * The same, for a record made before the harness answered (background start):
 * correct the model, route and context window it names. Returns the warnings.
 */
export async function correctStartedModel(
  desc: SessionDescriptor,
  input: Omit<Parameters<typeof startedModelFields>[0], "sentModel">,
): Promise<string[]> {
  const { fields, warnings } = await startedModelFields({ ...input, sentModel: desc.model })
  if (warnings.length === 0) return warnings
  if (!fields.route) delete desc.route
  Object.assign(desc, fields)
  // The window so far is the refused default's: drop it rather than keep it for
  // a model the catalog does not know. The first usage frame then fills it.
  delete desc.contextSize
  delete desc.contextSizeSource
  resetContextWindowForModel(desc, fields.model)
  return warnings
}

/** The model a box daemon recorded for its own session, off its `agent_start` answer. */
export function boxModelOf(remoteDesc: unknown): string | undefined {
  const { activeModel, model } = (remoteDesc ?? {}) as { activeModel?: unknown; model?: unknown }
  return [activeModel, model].find((m): m is string => typeof m === "string" && m.length > 0)
}
