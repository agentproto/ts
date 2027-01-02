/** A child started with nothing said about what it runs or bills on takes its parent's model and access. */
import { cloudMetaOf } from "@agentproto/cloud-agent"
import { reconcileModelRoute } from "../../catalog-models.js"
import { loadConfig } from "../../config/config.js"
import { harnessDefaultsFor } from "../../config/spawn-defaults.js"
import { getDefaultHarnessPreset } from "../../harness-preset-store.js"
import type { SessionAuthEcho } from "../../sessions/types.js"
import type { SpawnContext } from "./spawn-context.js"

/** No echo means no billing was resolved: the harness runs on its own login. */
function paidByOwnLogin(auth: SessionAuthEcho | undefined): boolean {
  if (!auth) return true
  return auth.mode === "subscription" && (auth.credentialSource === "cli-local-login" || auth.credentialSource === "none")
}

/**
 * Must run after presets and the agent manifest have been folded into
 * `ctx.input`, and before anything reads `model`/`access` (model checks, the
 * launch step's profile eligibility and credential resolution).
 *
 * The parent is only a session the daemon proved: the orchestrator scope, or
 * the session a verified token was minted for. `autoParentSessionId` and
 * `callerSessionId` can be a bare `?callerSessionId=` claim, which must not
 * get another session's billing access.
 */
export async function inheritParentModelAccess(ctx: SpawnContext): Promise<void> {
  const parentId = ctx.callerScope?.ownerSessionId ?? ctx.deps.callerCredentialSessionId
  const parent = parentId === undefined ? undefined : ctx.registry.get(parentId)
  if (!parent) return
  const { input } = ctx
  const harness = input.harness ?? input.adapter
  if (harness !== (parent.harness ?? parent.adapterSlug)) return
  // Same place on both sides. `input.cloud` is already folded into `cloudResolved` here.
  if (input.sandbox !== undefined || input.remoteParent !== undefined || ctx.cloudResolved !== undefined) return
  if (parent.remote || parent.sandboxId || parent.sandboxProvider || cloudMetaOf(parent)) return
  if (input.model !== undefined || input.access !== undefined || input.auth !== undefined || input.route !== undefined) return
  // Daemon config can name a credential or an endpoint for the harness too.
  const defaults = ctx.deps.loadDefaultsConfig ? await ctx.deps.loadDefaultsConfig() : (await loadConfig()).defaults
  const harnessDefaults = harnessDefaultsFor(defaults, input.adapter)
  if (harnessDefaults?.auth !== undefined) return
  // An inherited credential must never be sent to an endpoint the parent did not use.
  if ([input.options, harnessDefaults?.options, defaults?.options].some(options => options?.base_url)) return
  // A harness default preset without a profile means "bill on the harness's own login".
  if (await getDefaultHarnessPreset(harness)) return

  const profileRef = parent.accessProfile?.profileRef
  const { model, route } = reconcileModelRoute({ model: parent.model || undefined })
  // Without a profile the child gets no key and no gateway, so the model only follows
  // when nothing but the harness's own login paid for it.
  if (!profileRef && (route !== undefined || parent.route !== undefined || !paidByOwnLogin(parent.auth))) return
  ctx.input = {
    ...input,
    ...(model !== undefined ? { model } : {}),
    ...(route !== undefined ? { route } : {}),
    ...(profileRef ? { access: { profileRef } } : {}),
  }
  if (model === undefined && !profileRef) return
  ctx.spawnWarnings.push(
    `agent_start: no model or access was given; inherited from parent session ${parent.id}: ` +
      `${model ? `model "${model}"` : "no model"}, ` +
      `${profileRef ? `billing through profile "${profileRef}"` : "paid by the harness's own login"}. ` +
      "Pass `model` or `access.profileRef` to choose.",
  )
}
