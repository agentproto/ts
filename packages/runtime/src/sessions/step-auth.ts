/**
 * The login or key a host chose for a workflow step (`AgentStep.auth`),
 * resolved into the auth spec the adapter starts with. Same inputs and same
 * resolver as `spawnAgentSession` uses for `agent_start.auth` (which is what
 * `app_run` hands it), so the step's session receives what `app_run`'s would.
 * A choice that cannot be resolved throws; nothing falls back to ambient auth.
 */

import type { AdapterAuthDescriptor } from "../config/spawn-defaults.js"
import {
  AuthResolutionError,
  resolveAuthSpec,
  resolveSpawnDefaults,
  resolveSubscriptionCredential,
  SubscriptionSourceError,
  subscriptionSurfaceFor,
  type AuthEcho,
  type CredentialSource,
  type DefaultsAdapterAuthConfig,
} from "../config/spawn-defaults.js"
import { loadConfig } from "../config/config.js"
import { getProviderKey } from "../accounts/providers-store.js"
import { resolveClaudeCodeOauthToken, verifyLocalLoginPresent } from "../accounts/claude-code-oauth-source.js"
import { subscriptionOauthMethodId } from "../spawn/session-spawn/profile-auth.js"

export async function resolveStepAuth(input: {
  adapter: string
  descriptor: AdapterAuthDescriptor
  auth: DefaultsAdapterAuthConfig
  model?: string
}): Promise<{ spec: NonNullable<ReturnType<typeof resolveAuthSpec>>["spec"]; echo: AuthEcho } | undefined> {
  const { adapter, descriptor } = input
  const cfg = await loadConfig()
  const spawnDefaults = resolveSpawnDefaults(cfg.defaults, adapter, { auth: input.auth })
  const provider = spawnDefaults.auth.provider ?? descriptor.provider
  const external = subscriptionSurfaceFor(descriptor.authSubscription, provider)?.external === true
  const wantsExternalLogin =
    external &&
    spawnDefaults.auth.explicit &&
    (spawnDefaults.auth.requestedMode === "subscription" || spawnDefaults.auth.subscriptionSource !== undefined)
  const apiKeyStoreCredential =
    provider && spawnDefaults.auth.explicit && spawnDefaults.auth.apiKeyCredential === undefined
      ? await getProviderKey(provider)
      : undefined
  let subscriptionCredential: string | undefined
  let subscriptionCredentialSource: CredentialSource | undefined
  let externalSubscriptionVerified = false
  try {
    if (wantsExternalLogin) {
      await verifyLocalLoginPresent(adapter, adapter, subscriptionOauthMethodId(descriptor, provider))
      externalSubscriptionVerified = true
    } else {
      const sub = await resolveSubscriptionCredential(
        {
          ...(input.auth.token !== undefined ? { explicitToken: input.auth.token } : {}),
          ...(spawnDefaults.auth.subscriptionSource !== undefined ? { source: spawnDefaults.auth.subscriptionSource } : {}),
          ...(spawnDefaults.auth.subscriptionCredential !== undefined
            ? { fallbackStaticToken: spawnDefaults.auth.subscriptionCredential }
            : {}),
        },
        resolveClaudeCodeOauthToken,
      )
      subscriptionCredential = sub.credential
      subscriptionCredentialSource = sub.source
    }
    const result = resolveAuthSpec({
      descriptor,
      ...(input.model ? { model: input.model } : {}),
      ...(spawnDefaults.auth.provider ? { requestedProvider: spawnDefaults.auth.provider } : {}),
      ...(spawnDefaults.auth.requestedMode ? { requestedMode: spawnDefaults.auth.requestedMode } : {}),
      explicit: spawnDefaults.auth.explicit,
      ...(subscriptionCredential !== undefined ? { subscriptionCredential } : {}),
      ...(subscriptionCredentialSource !== undefined ? { subscriptionCredentialSource } : {}),
      ...(externalSubscriptionVerified ? { externalSubscriptionVerified } : {}),
      ...(spawnDefaults.auth.apiKeyCredential !== undefined ? { apiKeyConfigCredential: spawnDefaults.auth.apiKeyCredential } : {}),
      ...(apiKeyStoreCredential !== undefined ? { apiKeyStoreCredential } : {}),
    })
    return result ? { spec: result.spec, echo: result.echo } : undefined
  } catch (err) {
    if (err instanceof AuthResolutionError || err instanceof SubscriptionSourceError) {
      throw new Error(`agent step auth failed: ${err.message}`)
    }
    throw err
  }
}
