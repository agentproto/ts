/**
 * The login or key a host chose for a workflow step (`AgentStep.auth`),
 * resolved into the auth spec the adapter starts with. It follows the chain
 * `spawnAgentSession` runs for `agent_start.auth` (which is what `app_run`
 * hands it): config defaults merged by `resolveSpawnDefaults`, the model the
 * spawn will use (or the adapter's default), the provider and gateway derived
 * from it, the stored key under that provider, then `resolveAuthSpec`. A
 * choice that cannot be resolved throws; nothing falls back to ambient auth.
 */

import { getModelProvider } from "@agentproto/model-catalog/llm"
import {
  AuthResolutionError,
  forwardedSubaccountAuthInputs,
  inferAnthropicCompatibleGatewayProvider,
  modelIdPrefixProvider,
  resolveAuthSpec,
  resolveSpawnDefaults,
  resolveSubscriptionCredential,
  SubscriptionSourceError,
  subscriptionSurfaceFor,
  type AdapterAuthDescriptor,
  type AuthEcho,
  type CredentialSource,
} from "../config/spawn-defaults.js"
import { loadConfig } from "../config/config.js"
import { getProviderKey } from "../accounts/providers-store.js"
import { resolveClaudeCodeOauthToken, verifyLocalLoginPresent } from "../accounts/claude-code-oauth-source.js"
import { subscriptionOauthMethodId } from "../spawn/session-spawn/profile-auth.js"

export async function resolveStepAuth(input: {
  adapter: string
  descriptor: AdapterAuthDescriptor
  /** Empty: the user's configured defaults only (as a spawn with no `auth`). */
  auth: { mode?: "subscription" | "api-key"; source?: string }
  routeGateway?: string
  model?: string
  /** The adapter's own default model, used when none is named. */
  defaultModel?: string
}): Promise<{ spec: NonNullable<ReturnType<typeof resolveAuthSpec>>["spec"]; echo: AuthEcho; gateway?: string } | undefined> {
  const { adapter, descriptor } = input
  const cfg = await loadConfig()
  const named = input.auth.mode !== undefined || input.auth.source !== undefined
  const spawnDefaults = resolveSpawnDefaults(cfg.defaults, adapter, named ? { auth: input.auth } : {})
  const authModel = input.model ?? input.defaultModel
  const pinnedProvider = spawnDefaults.auth.provider
  const resolvedProvider =
    pinnedProvider ??
    descriptor.provider ??
    (authModel && descriptor.modelDerivedApiKey ? modelIdPrefixProvider(authModel) : undefined) ??
    (authModel ? getModelProvider(authModel) : undefined)
  const inferredGateway = inferAnthropicCompatibleGatewayProvider({
    ...(input.routeGateway ? { routeGateway: input.routeGateway } : {}),
    ...(authModel ? { model: authModel } : {}),
    descriptor,
    ...(pinnedProvider ? { requestedProvider: pinnedProvider } : {}),
    ...(spawnDefaults.auth.requestedMode ? { requestedMode: spawnDefaults.auth.requestedMode } : {}),
  })
  const effectiveGateway = input.routeGateway ?? inferredGateway
  const apiKeyStoreProvider = effectiveGateway ?? resolvedProvider
  const apiKeyStoreCredential =
    apiKeyStoreProvider && spawnDefaults.auth.explicit && spawnDefaults.auth.apiKeyCredential === undefined
      ? await getProviderKey(apiKeyStoreProvider)
      : undefined
  const external = subscriptionSurfaceFor(descriptor.authSubscription, resolvedProvider)?.external === true
  const wantsExternalLogin =
    external &&
    spawnDefaults.auth.explicit &&
    (spawnDefaults.auth.requestedMode === "subscription" || spawnDefaults.auth.subscriptionSource !== undefined)
  let subscriptionCredential: string | undefined
  let subscriptionCredentialSource: CredentialSource | undefined
  let externalSubscriptionVerified = false
  try {
    if (wantsExternalLogin) {
      await verifyLocalLoginPresent(adapter, adapter, subscriptionOauthMethodId(descriptor, resolvedProvider))
      externalSubscriptionVerified = true
    } else {
      const sub = await resolveSubscriptionCredential(
        {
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
      ...(authModel ? { model: authModel } : {}),
      ...(effectiveGateway ? { routeGateway: effectiveGateway } : {}),
      ...(pinnedProvider ? { requestedProvider: pinnedProvider } : {}),
      ...(spawnDefaults.auth.requestedMode ? { requestedMode: spawnDefaults.auth.requestedMode } : {}),
      explicit: spawnDefaults.auth.explicit,
      ...(subscriptionCredential !== undefined ? { subscriptionCredential } : {}),
      ...(subscriptionCredentialSource !== undefined ? { subscriptionCredentialSource } : {}),
      ...(externalSubscriptionVerified ? { externalSubscriptionVerified } : {}),
      ...(spawnDefaults.auth.apiKeyCredential !== undefined ? { apiKeyConfigCredential: spawnDefaults.auth.apiKeyCredential } : {}),
      ...(apiKeyStoreCredential !== undefined ? { apiKeyStoreCredential } : {}),
      ...forwardedSubaccountAuthInputs(spawnDefaults.auth),
      ...(spawnDefaults.auth.loginFile === true ? { loginFile: true } : {}),
    })
    return result ? { spec: result.spec, echo: result.echo, ...(inferredGateway !== undefined ? { gateway: inferredGateway } : {}) } : undefined
  } catch (err) {
    if (err instanceof AuthResolutionError || err instanceof SubscriptionSourceError) {
      throw new Error(`agent step auth failed: ${err.message}`)
    }
    throw err
  }
}
