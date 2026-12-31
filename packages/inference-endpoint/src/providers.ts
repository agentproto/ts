import { IncomingMessage, request as httpRequest } from 'http';
import { redactUrl } from './url-redact.js';
import { request as httpsRequest, RequestOptions } from 'https';
import { KNOWN_TRANSPARENT_PROVIDERS, isRecord } from './packs.js';
import {
  getConfiguredEndpoints,
  parseUpstreamUrl,
  type ConfigurableUpstream,
  type EndpointDefaultRequestFields,
} from './endpoints.js';

// Providers routables — sert d'allow-list pour l'override `?p=` et les préfixes
// transparents `provider/model`. Un `?p=<inconnu>` laisserait sinon hostname
// vide et échouerait plus loin avec une erreur opaque.
export const KNOWN_PROVIDERS = new Set([...KNOWN_TRANSPARENT_PROVIDERS]);

// Clés API par provider — forme fixe (accès `.openrouter` etc. typé `string`,
// pas soumis à noUncheckedIndexedAccess comme le serait un Record indexé).
export interface ProviderKeys {
  anthropic: string;
  moonshot: string;
  openrouter: string;
  requesty: string;
  zai: string;
  groq: string;
  xai: string;
  openai: string;
}

// Résolution des clés API d'hôtes depuis les variables d'environnement.
// Place un fichier .env à la racine du workspace ou exporte les variables
// d'environnement avant de démarrer le serveur.
function resolveSecretKeys(): ProviderKeys {
  return {
    anthropic: process.env.ANTHROPIC_API_KEY || '',
    moonshot: process.env.MOONSHOT_API_KEY || '',
    openrouter: process.env.OPENROUTER_API_KEY || '',
    requesty: process.env.REQUESTY_API_KEY || '',
    zai: process.env.ZHIPUAI_API_KEY || process.env.ZAI_API_KEY || '',
    groq: process.env.GROQ_API_KEY || '',
    xai: process.env.XAI_API_KEY || '',
    openai: process.env.OPENAI_API_KEY || '',
  };
}

export function getResolvedKeys(): ProviderKeys {
  return resolveSecretKeys();
}

/** Back-compat name — see {@link ConfigurableUpstream}. */
export type ForgeUpstream = ConfigurableUpstream;

/**
 * A "configurable" provider is any OpenAI-compatible upstream wired up purely
 * from two env vars: `<PROVIDER>_BASE_URL` (scheme/host/port/path prefix) and
 * `<PROVIDER>_API_KEY` (sent as `Authorization: Bearer`, the same header shape
 * every non-anthropic/moonshot provider already gets by default). `forge`
 * (self-hosted, no default host — only exists once its base URL is set, key
 * optional) and `nebius` (hosted, has a default host, key required like every
 * fixed-hostname provider) are both instances of this — see the README's
 * "Adding an OpenAI-compatible upstream provider" section.
 */
export interface ConfigurableProviderSpec {
  baseUrlEnv: string;
  apiKeyEnv: string;
  /**
   * Present ⇒ the base-URL env var is an override, not a switch — the
   * provider works out of the box against this default host (nebius).
   * Absent ⇒ the provider only exists once its base-URL env var is set
   * (forge — no sensible default for a self-hosted server).
   */
  defaultBaseUrl?: string;
  /**
   * false (forge) ⇒ a request proceeds with no `Authorization` header when
   * the key is unset, instead of the usual 401. true (nebius, and implicitly
   * every fixed-hostname provider) ⇒ a missing key 401s exactly like today.
   */
  keyRequired: boolean;
}

const CONFIGURABLE_PROVIDERS: Record<string, ConfigurableProviderSpec> = {
  forge: { baseUrlEnv: 'FORGE_BASE_URL', apiKeyEnv: 'FORGE_API_KEY', keyRequired: false },
  nebius: {
    baseUrlEnv: 'NEBIUS_BASE_URL',
    apiKeyEnv: 'NEBIUS_API_KEY',
    defaultBaseUrl: 'https://api.studio.nebius.com/v1',
    keyRequired: true,
  },
};

/** false for every fixed-hostname provider and nebius; true for forge and every
 *  file-configured named endpoint — a private/LAN server may be keyless. */
export function isUpstreamKeyOptional(provider: string): boolean {
  return getConfigurableProviderSpec(provider)?.keyRequired === false;
}

/**
 * Human-readable reason a configurable provider's `<model>` request can't be
 * routed: unset (forge — no default host) or malformed (either provider,
 * including a bad override on one that does have a default).
 */
function configurableProviderUnavailableMessage(provider: string): string {
  const spec = CONFIGURABLE_PROVIDERS[provider];
  if (!spec) return `Provider "${provider}" is not configured.`;
  if (spec.defaultBaseUrl) {
    return `"${provider}" upstream is misconfigured — ${spec.baseUrlEnv} is set but invalid (must be a valid http:// or https:// URL).`;
  }
  return `${provider} provider not configured — set ${spec.baseUrlEnv} to enable "${provider}/<model>" routing.`;
}

/**
 * Parse one base-URL value into a routable upstream; shared by every
 * env-configured provider (forge, nebius). Wraps the pure
 * {@link parseUpstreamUrl} with a one-time warning on failure — a file-
 * configured endpoint doesn't need this wrapper since its baseUrl is already
 * validated at load time (see endpoints.ts's parseEndpointsConfig).
 */
function parseConfigurableUpstreamUrl(value: string, provider: string): ConfigurableUpstream | null {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    warnUpstreamOnce(`${provider}:bad-url`, `[Proxy][${provider}] "${redactUrl(value)}" is not a valid URL; ${provider} provider disabled.`);
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    warnUpstreamOnce(`${provider}:bad-scheme`, `[Proxy][${provider}] "${redactUrl(value)}" must use http:// or https://; ${provider} provider disabled.`);
    return null;
  }
  return parseUpstreamUrl(value);
}

/**
 * Parse `FORGE_BASE_URL` into a routable upstream. Unlike every other
 * provider here (fixed https hostname, implicit :443), forge points at a
 * private, self-hosted OpenAI-compatible server (vLLM `--enable-lora`) so the
 * scheme, host, port, and path prefix are all env-configured — e.g.
 * `http://10.0.10.20:8000/v1`. Returns null when unset or malformed, which
 * callers treat as "forge provider not configured" (a 400, never a crash).
 */
export function resolveForgeBaseUrl(raw: string | undefined = process.env.FORGE_BASE_URL): ConfigurableUpstream | null {
  const value = raw?.trim();
  if (!value) return null;
  return parseConfigurableUpstreamUrl(value, 'forge');
}

/**
 * Resolve the Nebius AI Studio upstream. Defaults to the public
 * `https://api.studio.nebius.com/v1` endpoint — nebius works with just
 * `NEBIUS_API_KEY` set. `NEBIUS_BASE_URL` overrides it, e.g. to point at a
 * Nebius *dedicated* endpoint on a different host, with no code change.
 * Returns null only when the override is set but malformed — an unset
 * `NEBIUS_BASE_URL` is the normal case and resolves to the default.
 */
export function resolveNebiusBaseUrl(raw: string | undefined = process.env.NEBIUS_BASE_URL): ConfigurableUpstream | null {
  const value = raw?.trim() || CONFIGURABLE_PROVIDERS.nebius!.defaultBaseUrl!;
  return parseConfigurableUpstreamUrl(value, 'nebius');
}

/**
 * A configurable provider's routing info, resolved uniformly regardless of
 * whether it's one of the two static env-configured providers (forge,
 * nebius) or a file-configured named endpoint. This is the "ONE code path"
 * every dispatch site (the /v1/messages switch, /v1/chat/completions,
 * /v1/responses, GET /v1/models merging, GET /v1/endpoints) goes through —
 * adding a new named endpoint to the JSON file never needs a new case
 * anywhere in this file.
 */
export interface ResolvedConfigurableProvider {
  /** false ⇒ a request proceeds with no Authorization header when the key is
   *  unset (forge, every file endpoint — a private/LAN server may be
   *  keyless). true ⇒ a missing key 401s (nebius only). */
  keyRequired: boolean;
  /** Env var the key is read from. Undefined ⇒ this endpoint never sends a key. */
  apiKeyEnv?: string;
  defaultRequestFields?: EndpointDefaultRequestFields;
  resolveUpstream(): ConfigurableUpstream | null;
  unavailableMessage(): string;
}

/**
 * Look up `provider` as a configurable provider — forge/nebius (env-
 * configured, unchanged from before) or a named endpoint from the JSON file
 * (see endpoints.ts). Returns undefined for every fixed-hostname provider
 * (anthropic, groq, …), which callers fall through to their existing switch
 * for.
 */
/**
 * A paired HOST's own inference endpoint, addressed transparently as
 * `<endpointId>@<device>` (DEVICES-PLAN item 2) — e.g. `ollama@work-mac`,
 * where `work-mac` is whatever `agentproto devices list` shows for that
 * host (fingerprint or friendly name) and `ollama` is an endpoint id on the
 * far side's OWN llm-endpoint gateway, not this one. `device` excludes `@`
 * and `/` so the split is unambiguous against a bare `<id>/<model>`
 * reference (no file-configured endpoint id may contain `@` either, since
 * `parseEndpointsConfig` never validates that — this pattern is what makes
 * it safe not to).
 */
export const DEVICE_PROVIDER_RE = /^(.+)@([^@/]+)$/;

export function parseDeviceProvider(provider: string): { endpointId: string; device: string } | null {
  const m = DEVICE_PROVIDER_RE.exec(provider);
  return m ? { endpointId: m[1]!, device: m[2]! } : null;
}

/**
 * Resolve a `<endpointId>@<device>` provider to the LOCAL agentproto
 * daemon's own device-inference forward route (DEVICES-PLAN item 2) —
 * `packages/runtime/src/http/http-server.ts`'s `POST
 * /devices/:id/exec-stream/<subpath>`, which relays through the daemon's
 * `HostRegistry` to the OTHER daemon's `/device-inference/*` (gated there to
 * a host-scoped pairing only). `LLM_ENDPOINT_DAEMON_URL` /
 * `LLM_ENDPOINT_DAEMON_TOKEN` are injected by
 * `packages/runtime/src/llm-endpoint-registry.ts` when THIS sidecar was
 * spawned by an agentproto daemon — absent (e.g. llm-endpoint run
 * standalone) makes every `@device` reference "not configured", never a
 * crash. `keyRequired: true` so a missing/wrong token 401s instead of
 * silently forwarding with no `Authorization` — the daemon's
 * `/devices/:id/exec-stream` bearer gate has no loopback bypass, unlike most
 * of its other routes (see `HOST_SCOPE_HEADER`'s doc comment for why).
 */
function resolveDeviceProviderSpec(device: string): ResolvedConfigurableProvider {
  const unavailableMessage = () =>
    `"@${device}" device-inference routing requires this llm-endpoint sidecar to be started by an ` +
    'agentproto daemon (LLM_ENDPOINT_DAEMON_URL is unset) — run it via `agentproto serve` with ' +
    'features.llmEndpoint on, not as a bare standalone process.';
  return {
    keyRequired: true,
    apiKeyEnv: 'LLM_ENDPOINT_DAEMON_TOKEN',
    resolveUpstream: () => {
      const daemonUrl = process.env.LLM_ENDPOINT_DAEMON_URL?.trim();
      if (!daemonUrl) return null;
      const base = parseUpstreamUrl(daemonUrl);
      if (!base) return null;
      return {
        ...base,
        pathPrefix: `${base.pathPrefix}/devices/${encodeURIComponent(device)}/exec-stream/device-inference/v1`,
      };
    },
    unavailableMessage,
  };
}

export function getConfigurableProviderSpec(provider: string): ResolvedConfigurableProvider | undefined {
  const staticSpec = CONFIGURABLE_PROVIDERS[provider];
  if (staticSpec) {
    return {
      keyRequired: staticSpec.keyRequired,
      apiKeyEnv: staticSpec.apiKeyEnv,
      resolveUpstream: () => (provider === 'forge' ? resolveForgeBaseUrl() : resolveNebiusBaseUrl()),
      unavailableMessage: () => configurableProviderUnavailableMessage(provider),
    };
  }
  const fileEndpoint = getConfiguredEndpoints().find((e) => e.id === provider);
  if (fileEndpoint) {
    // Validated (a syntactically valid http(s) URL) at config-load time —
    // parseUpstreamUrl cannot fail here, but a defensive null-safe caller is
    // cheaper than a non-null assertion that a future load-path change could
    // silently invalidate.
    const upstream = parseUpstreamUrl(fileEndpoint.baseUrl);
    return {
      keyRequired: false,
      apiKeyEnv: fileEndpoint.apiKeyEnv,
      defaultRequestFields: fileEndpoint.defaultRequestFields,
      resolveUpstream: () => upstream,
      unavailableMessage: () => `"${provider}" endpoint is misconfigured (invalid baseUrl).`,
    };
  }
  const deviceRoute = parseDeviceProvider(provider);
  if (deviceRoute) return resolveDeviceProviderSpec(deviceRoute.device);
  return undefined;
}

/**
 * Merges an endpoint's `defaultRequestFields` UNDER the client's own request
 * — openai-kind dispatch only, mirrors a reference router's
 * `defaultRequestFields` (see endpoints.ts). Arbitrary top-level fields: the
 * client wins per top-level key; for an object-valued key (e.g. vLLM's
 * `chat_template_kwargs`) present on both sides, they merge one level deep
 * with the client's sub-keys winning.
 *
 * `skipKeys` lets a caller withhold specific default keys for reasons the
 * generic client-wins rule can't see on its own — e.g. the Anthropic
 * `/v1/messages` path, where a client's `thinking: {type:"enabled"}` is
 * consumed (and discarded) by `adaptAnthropicToOpenAI` before this runs, so
 * there is no `reasoning_effort` on `payload` for "client wins" to protect.
 */
export function applyDefaultRequestFields(
  payload: Record<string, unknown>,
  defaults: EndpointDefaultRequestFields | undefined,
  skipKeys?: ReadonlySet<string>,
): void {
  if (!defaults) return;
  for (const [key, value] of Object.entries(defaults)) {
    if (skipKeys?.has(key)) continue;
    const existing = payload[key];
    if (existing === undefined) {
      payload[key] = value;
    } else if (isRecord(existing) && isRecord(value)) {
      payload[key] = { ...value, ...existing };
    }
    // else: client already sent a non-mergeable value for this key — client wins, leave as-is.
  }
}

/**
 * Dispatch an outbound upstream request over plain http or tls, chosen by
 * `protocol`. Every fixed-hostname provider is https, so this only matters
 * for a configurable provider like forge (private upstream, http OR https,
 * non-443 port).
 */
export function sendUpstreamRequest(
  protocol: 'http' | 'https',
  options: RequestOptions,
  callback: (res: IncomingMessage) => void,
) {
  return protocol === 'http' ? httpRequest(options, callback) : httpsRequest(options, callback);
}

// OpenAI-compatible chat/completions endpoint for the OpenAI surface and the
// Responses API facade. Returns null for providers that only speak the
// Anthropic Messages shape (anthropic itself has no /chat/completions
// endpoint) so callers can fail loud with a 400 instead of misrouting. `port`/
// `protocol` default to 443/https when absent (every fixed-hostname provider).
export function getChatCompletionsEndpoint(provider: string): { hostname: string; path: string; port?: number; protocol?: 'http' | 'https' } | null {
  const configurableSpec = getConfigurableProviderSpec(provider);
  if (configurableSpec) {
    const upstream = configurableSpec.resolveUpstream();
    if (!upstream) return null;
    return { hostname: upstream.hostname, path: `${upstream.pathPrefix}/chat/completions`, port: upstream.port, protocol: upstream.protocol };
  }
  switch (provider) {
    case 'anthropic':
      return null;
    case 'openrouter':
      return { hostname: 'openrouter.ai', path: '/api/v1/chat/completions' };
    case 'requesty':
      return { hostname: 'router.requesty.ai', path: '/v1/chat/completions' };
    case 'zai':
      return { hostname: 'open.bigmodel.cn', path: '/api/paas/v4/chat/completions' };
    case 'groq':
      return { hostname: 'api.groq.com', path: '/openai/v1/chat/completions' };
    case 'xai':
      return { hostname: 'api.x.ai', path: '/v1/chat/completions' };
    case 'openai':
      return { hostname: 'api.openai.com', path: '/v1/chat/completions' };
    case 'moonshot':
    default:
      return { hostname: 'api.moonshot.ai', path: '/v1/chat/completions' };
  }
}

// Log-once dedupe so a persistent misconfig (e.g. non-darwin keychain) doesn't
// spam a warning on every single request.
const _warnedUpstream = new Set<string>();
export function warnUpstreamOnce(key: string, message: string): void {
  if (_warnedUpstream.has(key)) return;
  _warnedUpstream.add(key);
  console.warn(message);
}

