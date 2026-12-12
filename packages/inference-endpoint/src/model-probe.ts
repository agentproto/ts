import { RequestOptions } from 'https';
import { isRecord } from './packs.js';
import { parseUpstreamUrl, type ConfigurableUpstream, type EndpointConfig } from './endpoints.js';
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

/**
 * Live GET `${FORGE_BASE_URL}/models`, for merging into GET /v1/models.
 * Unlike every other provider here (a fixed, committed pack of model ids),
 * forge's LoRA adapters are registered on the vLLM server itself and unknown
 * ahead of time — so the id list can only come from asking it. Best-effort:
 * any failure (unset/invalid URL, network error, bad JSON, timeout) resolves
 * to an empty list rather than failing the whole /v1/models response.
 * nebius is not merged this way — its catalog is a well-known, static id
 * list a client already knows, unlike forge's dynamically-registered LoRAs.
 * Uncached — forge's base URL/key can change (env) between requests within
 * the same process, unlike a file-configured endpoint (see
 * fetchFileEndpointModelIds's 30s cache below).
 */
export async function fetchForgeModelIds(): Promise<string[]> {
  const forge = resolveForgeBaseUrl();
  if (!forge) return [];
  const cred = await resolveUpstreamCredential('forge');
  return (await probeOpenAiModels(forge, cred, 4000)).ids;
}

export const ENDPOINT_MODEL_PROBE_TIMEOUT_MS = 4000;
export const ENDPOINT_MODEL_CACHE_TTL_MS = 30_000;
export const _endpointProbeCache = new Map<string, { expiresAt: number; result: ModelProbeResult }>();

/**
 * Live GET `<baseUrl>/models` for one file-configured endpoint, for merging
 * into GET /v1/models as `<id>/<model>` (same idea as fetchForgeModelIds,
 * generalized to N endpoints). Cached for 30s per endpoint id — unlike forge,
 * a client may probe several named endpoints in quick succession (each model
 * listed under its own endpoint), so an uncached fan-out would multiply
 * upstream round-trips on every /v1/models call.
 */
export async function probeFileEndpointModels(endpoint: EndpointConfig): Promise<ModelProbeResult> {
  const now = Date.now();
  const cached = _endpointProbeCache.get(endpoint.id);
  if (cached && cached.expiresAt > now) return cached.result;
  const upstream = parseUpstreamUrl(endpoint.baseUrl);
  if (!upstream) return { ok: false, ids: [] };
  const cred = await resolveUpstreamCredential(endpoint.id);
  const result = await probeOpenAiModels(upstream, cred, ENDPOINT_MODEL_PROBE_TIMEOUT_MS);
  _endpointProbeCache.set(endpoint.id, { expiresAt: now + ENDPOINT_MODEL_CACHE_TTL_MS, result });
  return result;
}

