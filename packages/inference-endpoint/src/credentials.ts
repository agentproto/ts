import { getAuthProfile, KeychainStore } from '@agentproto/auth';
import {
  ProviderKeys,
  getConfigurableProviderSpec,
  getResolvedKeys,
  warnUpstreamOnce,
} from './providers.js';

export function getApiKey(provider: string): string {
  // Configurable providers (forge, nebius, and every named endpoint from the
  // JSON file) sit outside the fixed 8-provider ProviderKeys/CANONICAL_UPSTREAMS
  // shape (env-configured URL, an optional key) — resolved separately via
  // their own apiKeyEnv rather than widening that shape for providers that
  // don't fit its "always-on, fixed hostname" assumptions.
  const configurable = getConfigurableProviderSpec(provider);
  if (configurable) return configurable.apiKeyEnv ? (process.env[configurable.apiKeyEnv] || '') : '';
  return getResolvedKeys()[provider as keyof ProviderKeys] || '';
}

// ── Named-auth-profile credential resolution ──────────────────────────────
// An upstream can be authenticated from a NAMED auth-profile
// (`@agentproto/auth`) instead of only per-provider env vars. Map a provider
// to a profile id via `LLM_ENDPOINT_PROFILE_<PROVIDER_UPPER>`
// (e.g. LLM_ENDPOINT_PROFILE_ANTHROPIC=claude-team). Absent → the
// existing env-key path is used, byte-identical to before.

// Anthropic OAuth wire constants — re-declared locally as string literals
// (mirrors remaining-quota.ts:179-181) so this package never imports
// @agentproto/runtime.
export const ANTHROPIC_VERSION = '2023-06-01';
export const ANTHROPIC_OAUTH_BETA = 'oauth-2025-04-20';

export type UpstreamAuthMethod = 'api-key' | 'oauth-bearer';

/** A resolved upstream credential: the secret plus the header shape to use. */
export interface UpstreamCredential {
  value: string;
  method: UpstreamAuthMethod;
}

export function upstreamProfileEnvVar(provider: string): string {
  return `LLM_ENDPOINT_PROFILE_${provider.toUpperCase()}`;
}

// Anthropic OAuth Access Tokens (subscription OATs) are shape-identifiable —
// `sk-ant-oat…` — and require `Authorization: Bearer`, never `x-api-key`.
// Mirrors the same prefix check adapters/mastra-agent and the pi CLI's own
// SDK use; re-declared locally (not imported) for the same reason as the
// ANTHROPIC_VERSION/ANTHROPIC_OAUTH_BETA constants above — this package
// never imports @agentproto/runtime.
export function isAnthropicOAuthToken(provider: string, value: string): boolean {
  return provider === 'anthropic' && value.startsWith('sk-ant-oat');
}

/**
 * Resolve the outbound credential for `provider`. Mirrors getApiKey()'s
 * provider-string contract but returns the credential AND the header method.
 *
 * - `LLM_ENDPOINT_PROFILE_<P>` set → resolve the named profile:
 *     • missing / disabled          → undefined (caller 401s, as today)
 *     • source-backed (no credRef)  → undefined + a clear follow-up log
 *                                      (self-refresh not supported here yet)
 *     • credentialRef-backed        → { value, method: profile.method }
 *     • keychain read returns null (credential absent / present-but-unreadable
 *       on a supported host, e.g. a locked Keychain) → undefined (fail-closed;
 *       caller 401s — we do NOT silently downgrade a mapped profile to the env
 *       key)
 *     • keychain read throws (platform-unsupported backend, e.g. non-darwin
 *       host) → env-key fallback + a one-time log; never crashes the request
 * - no mapping → env-key path: method is derived from the credential's own
 *   shape, not hardcoded — an anthropic env key that is actually a
 *   subscription OAT (`sk-ant-oat…`, e.g. injected by the runtime's
 *   billing-auth resolver for a modelDerivedApiKey adapter with no
 *   `authSubscription`, such as pi) resolves to "oauth-bearer" so
 *   {@link buildUpstreamAuthHeaders} sends it as `Authorization: Bearer`
 *   instead of `x-api-key` — Anthropic hard-401s an OAT presented as
 *   `x-api-key` ("invalid x-api-key"). Any other anthropic key, and every
 *   other provider, keeps "api-key" exactly as before.
 */
export async function resolveUpstreamCredential(
  provider: string,
): Promise<UpstreamCredential | undefined> {
  const profileId = process.env[upstreamProfileEnvVar(provider)]?.trim();
  if (profileId) {
    const profile = await getAuthProfile(profileId);
    if (!profile || profile.disabled) {
      warnUpstreamOnce(
        `profile:${provider}:${profileId}`,
        `[Proxy][auth] profile "${profileId}" mapped for provider "${provider}" is ${profile ? 'disabled' : 'missing'}; request will 401. Enable/create it or unset ${upstreamProfileEnvVar(provider)}.`,
      );
      return undefined;
    }
    if (!profile.credentialRef) {
      // Source-backed profile (e.g. source:"claude-code-oauth"). Self-refresh
      // would require re-homing a runtime helper — out of scope for the proxy.
      warnUpstreamOnce(
        `source:${provider}:${profileId}`,
        `[Proxy][auth] profile "${profileId}" is source-backed (source="${profile.source ?? '?'}"); source-backed profiles are not yet supported by the proxy — use a credentialRef profile or a per-provider API-key env var instead. Request will 401.`,
      );
      return undefined;
    }
    try {
      const stored = await new KeychainStore().read({ path: profile.credentialRef });
      if (!stored) {
        // Read succeeded but the credential is absent / unreadable (e.g. a
        // locked or emptied Keychain entry on a supported host). Fail closed —
        // do NOT fall back to the env key, which could silently swap in a
        // different credential for a deliberately-mapped profile.
        warnUpstreamOnce(
          `noref:${provider}:${profileId}`,
          `[Proxy][auth] profile "${profileId}" credentialRef resolved no stored credential; failing closed — request will 401 (no env-key fallback for a mapped profile).`,
        );
        return undefined;
      }
      return { value: stored.value, method: profile.method };
    } catch (err) {
      // Keychain backend unusable on this host (platform-unsupported, e.g. a
      // non-darwin host with no Keychain) → fall back to the env key rather than
      // failing the request. This is the ONLY keychain path that degrades to the
      // env key; a null read above fails closed instead.
      warnUpstreamOnce(
        `keychain:${provider}:${profileId}`,
        `[Proxy][auth] keychain backend unavailable for profile "${profileId}" (${(err as Error).message}); platform-unsupported — falling back to the ${provider} env key.`,
      );
      // fall through to the env-key path below
    }
  }
  // No mapping (or keychain fallback): existing env-key path, method now
  // shape-derived instead of hardcoded (see doc comment above).
  const value = getApiKey(provider);
  return { value, method: isAnthropicOAuthToken(provider, value) ? 'oauth-bearer' : 'api-key' };
}

/**
 * Single source of truth for the outbound upstream-auth header shape. Given a
 * resolved credential, returns the auth-related headers to merge into the
 * request. For an `api-key` credential each provider keeps its existing header
 * exactly; for `oauth-bearer` (only meaningful on the anthropic upstream) it
 * emits the Bearer + anthropic-version + anthropic-beta triple.
 *
 * Fail-closed: an `oauth-bearer` credential (e.g. a Claude subscription OAT)
 * resolved for a NON-anthropic provider returns `null` — the token is never
 * emitted to a third-party upstream. Callers MUST treat `null` as a hard 401
 * and send no request.
 */
export function buildUpstreamAuthHeaders(
  provider: string,
  cred: UpstreamCredential,
): Record<string, string> | null {
  const { value, method } = cred;

  if (method === 'oauth-bearer') {
    if (provider !== 'anthropic') {
      // oauth-bearer is only meaningful for the anthropic upstream. Sending a
      // Claude subscription OAT to any other host would leak the token to a
      // third party — reject rather than forward it.
      warnUpstreamOnce(
        `oauth-misconfig:${provider}`,
        `[Proxy][auth] oauth-bearer credential resolved for non-anthropic provider "${provider}"; refusing to forward it (subscription/oauth credentials are only valid for the anthropic upstream). Request will 401.`,
      );
      return null;
    }
    return {
      'Authorization': `Bearer ${value}`,
      'anthropic-version': ANTHROPIC_VERSION,
      'anthropic-beta': ANTHROPIC_OAUTH_BETA,
    };
  }

  // api-key — preserve each provider's existing header shape verbatim.
  switch (provider) {
    case 'anthropic':
      return { 'x-api-key': value, 'anthropic-version': ANTHROPIC_VERSION };
    case 'moonshot':
      return { 'X-API-Key': value };
    // openrouter/requesty also set `anthropic-version` at their call sites
    // (left inline — it is a request-shape header, not an auth header).
    default:
      return { 'Authorization': `Bearer ${value}` };
  }
}

/**
 * Fail-closed guard for the OpenAI-compatible surfaces (/v1/responses,
 * /v1/chat/completions). Those surfaces are ALWAYS non-anthropic
 * (getChatCompletionsEndpoint returns null for anthropic) and forward the
 * resolved credential as `Authorization: Bearer <value>` — so only an
 * `api-key` credential may be used. A subscription/oauth credential (e.g. a
 * Claude OAT) must be rejected, never leaked to a third-party host.
 *
 * Returns true when the credential may proceed on this surface. An absent
 * credential returns true here (the caller's missing-key check 401s it).
 */
export function isCredentialAllowedOnOpenAiSurface(
  cred: UpstreamCredential | undefined,
): boolean {
  return !cred || cred.method === 'api-key';
}

