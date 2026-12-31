import { RequestOptions } from 'https';
import { isRecord } from './packs.js';
import { getConfiguredEndpoints, parseUpstreamUrl, type ConfigurableUpstream, type EndpointConfig } from './endpoints.js';
import { resolveForgeBaseUrl, sendUpstreamRequest } from './providers.js';
import { UpstreamCredential, resolveUpstreamCredential } from './credentials.js';

/** Outcome of an OpenAI-compatible `/models` probe: `ok` distinguishes "asked
 *  and it answered" (even with zero models) from "unreachable / malformed
 *  response" — used by GET /v1/endpoints' `reachable` field. */
export interface ModelProbeResult {
  ok: boolean;
  ids: string[];
}

/**
 * GET `<pathPrefix>/models` against a resolved upstream and parse the
 * OpenAI-shaped `{data:[{id}]}` list. Best-effort: any failure (network
 * error, non-JSON body, timeout) resolves `{ok:false, ids:[]}` rather than
 * rejecting — the caller decides whether that's fatal.
 */
export function probeOpenAiModels(upstream: ConfigurableUpstream, cred: UpstreamCredential | undefined, timeoutMs: number): Promise<ModelProbeResult> {
  const headers: Record<string, string> = {};
  if (cred?.value) headers['Authorization'] = `Bearer ${cred.value}`;
  return new Promise((resolvePromise) => {
    const options: RequestOptions = {
      hostname: upstream.hostname,
      port: upstream.port,
      path: `${upstream.pathPrefix}/models`,
      method: 'GET',
      headers,
    };
    const req = sendUpstreamRequest(upstream.protocol, options, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => {
        try {
          const parsed: unknown = JSON.parse(body);
          const data = isRecord(parsed) && Array.isArray(parsed.data) ? parsed.data : [];
          const ids: string[] = data
            .map((m: unknown) => (isRecord(m) && typeof m.id === 'string' ? m.id : null))
            .filter((id: string | null): id is string => id !== null);
          resolvePromise({ ok: true, ids });
        } catch {
          resolvePromise({ ok: false, ids: [] });
        }
      });
    });
    req.on('error', () => resolvePromise({ ok: false, ids: [] }));
    req.setTimeout(timeoutMs, () => {
      req.destroy();
      resolvePromise({ ok: false, ids: [] });
    });
    req.end();
  });
}

/** How short a probe may be before it counts as "unreachable" rather than
 *  "slow": forge is usually a local/LAN vLLM box, so the common failure is
 *  "not running at all", not a cold start. Kept short on purpose — GET
 *  /v1/models must never wait 4s on a box that isn't there (it used to). */
export const FORGE_MODEL_PROBE_TIMEOUT_MS = 1500;

export const ENDPOINT_MODEL_PROBE_TIMEOUT_MS = 4000;
const ENDPOINT_MODEL_CACHE_TTL_MS = 30_000;
const _endpointProbeCache = new Map<string, { expiresAt: number; result: ModelProbeResult }>();

/** One cache entry per resolved forge base URL (`protocol://host:port/prefix`),
 *  so pointing FORGE_BASE_URL somewhere else in-process misses the old entry
 *  instead of serving the previous box's ids. Negative results are cached too:
 *  an offline forge must not cost a timeout on every /v1/models call. */
const _forgeProbeCache = new Map<string, { expiresAt: number; result: ModelProbeResult }>();

/** Drop the cached forge probe (all base URLs) — tests, and any future
 *  explicit invalidation hook. */
export function resetForgeModelProbeCache(): void {
  _forgeProbeCache.clear();
}

/**
 * Warn once per 30s cache window per endpoint. GET /v1/models is called
 * often (every client discovery); an unreachable local server is expected
 * and stays visible through GET /v1/endpoints' `reachable:false`, so this is
 * a single line per window, not a line per request.
 */
function warnEndpointUnreachable(id: string, baseUrl: string): void {
  console.warn(`[llm-endpoint] Model server "${id}" (${baseUrl}) did not answer its /models probe — its models are left out of /v1/models; see GET /v1/endpoints for health.`);
}

/** Probe result of one mergeable model server (forge or a named endpoint). */
export interface EndpointModelProbe {
  /** Named-endpoint id, or `'forge'`. */
  id: string;
  result: ModelProbeResult;
}

/**
 * Live GET `${FORGE_BASE_URL}/models`, for merging into GET /v1/models.
 * Unlike every other provider here (a fixed, committed pack of model ids),
 * forge's LoRA adapters are registered on the vLLM server itself and unknown
 * ahead of time — so the id list can only come from asking it. Best-effort:
 * any failure (unset/invalid URL, network error, bad JSON, timeout) resolves
 * to an empty list rather than failing the whole /v1/models response.
 * nebius is not merged this way — its catalog is a well-known, static id
 * list a client already knows, unlike forge's dynamically-registered LoRAs.
 * Cached for 30s per base URL (negative results included) with a short
 * FORGE_MODEL_PROBE_TIMEOUT_MS, so an offline forge costs at most one short
 * timeout per window instead of one per request — on every /v1/models call,
 * this runs in parallel with the named-endpoint probes.
 */
export async function fetchForgeModelIds(): Promise<string[]> {
  return (await probeForgeModels()).ids;
}

/** Same probe as fetchForgeModelIds, but keeps the `ok` flag so callers can
 *  tell "unreachable" from "reachable, zero models". */
export async function probeForgeModels(): Promise<ModelProbeResult> {
  const forge = resolveForgeBaseUrl();
  if (!forge) return { ok: false, ids: [] };
  const key = `${forge.protocol}://${forge.hostname}:${forge.port}${forge.pathPrefix}`;
  const now = Date.now();
  const cached = _forgeProbeCache.get(key);
  if (cached && cached.expiresAt > now) return cached.result;
  const cred = await resolveUpstreamCredential('forge');
  const result = await probeOpenAiModels(forge, cred, FORGE_MODEL_PROBE_TIMEOUT_MS);
  _forgeProbeCache.set(key, { expiresAt: now + ENDPOINT_MODEL_CACHE_TTL_MS, result });
  if (!result.ok) warnEndpointUnreachable('forge', key);
  return result;
}

/**
 * Live GET `<baseUrl>/models` for one file-configured endpoint, for merging
 * into GET /v1/models as `<id>/<model>` (same idea as fetchForgeModelIds,
 * generalized to N endpoints). Cached for 30s per endpoint id — a client may
 * probe several named endpoints in quick succession (each model listed under
 * its own endpoint), so an uncached fan-out would multiply upstream
 * round-trips on every /v1/models call.
 */
export async function probeFileEndpointModels(endpoint: EndpointConfig): Promise<ModelProbeResult> {
  const now = Date.now();
  const cached = _endpointProbeCache.get(endpoint.id);
  if (cached && cached.expiresAt > now) return cached.result;
  const upstream = parseUpstreamUrl(endpoint.baseUrl);
  if (!upstream) {
    // Config-invalid at load time; nothing to probe, no warning (the config
    // error is already reported by the endpoints-file loader).
    return { ok: false, ids: [] };
  }
  const cred = await resolveUpstreamCredential(endpoint.id);
  const result = await probeOpenAiModels(upstream, cred, ENDPOINT_MODEL_PROBE_TIMEOUT_MS);
  _endpointProbeCache.set(endpoint.id, { expiresAt: now + ENDPOINT_MODEL_CACHE_TTL_MS, result });
  if (!result.ok) warnEndpointUnreachable(endpoint.id, endpoint.baseUrl);
  return result;
}

/**
 * Probe forge plus every file-configured endpoint CONCURRENTLY, and return
 * the list of probe results that answered with a non-empty id list — the
 * order-independent work GET /v1/models needs for its merge. One unreachable
 * server only costs its own (cached, bounded) timeout, not the sum of them:
 * sequential probing was what made /v1/models take ~5s with forge and one
 * named endpoint both offline.
 */
export async function probeMergeableEndpoints(): Promise<EndpointModelProbe[]> {
  const forge = probeForgeModels().then((result): EndpointModelProbe => ({ id: 'forge', result }));
  const named = getConfiguredEndpoints().map((endpoint) =>
    probeFileEndpointModels(endpoint).then((result): EndpointModelProbe => ({ id: endpoint.id, result })),
  );
  const all = await Promise.all([forge, ...named]);
  return all.filter((p) => p.result.ids.length > 0);
}

