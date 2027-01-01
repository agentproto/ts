import { RequestOptions } from 'https';
import { createHash } from 'node:crypto';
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
 *
 * `timeoutMs` is an ABSOLUTE deadline for the whole probe, not a socket
 * inactivity timeout: `req.setTimeout` only fires after `timeoutMs` with no
 * bytes moving, so a slow DNS lookup, a slow connect, or a server dribbling a
 * chunk every second would hold the request open indefinitely — exactly the
 * stall this probe exists to avoid. A single timer covers the request and is
 * cleared on every terminal path; the first terminal event wins, so a late
 * `error`/`end` after the deadline cannot resolve twice.
 */
export function probeOpenAiModels(upstream: ConfigurableUpstream, cred: UpstreamCredential | undefined, timeoutMs: number): Promise<ModelProbeResult> {
  const headers: Record<string, string> = {};
  if (cred?.value) headers['Authorization'] = `Bearer ${cred.value}`;
  return new Promise((resolvePromise) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settle = (result: ModelProbeResult): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolvePromise(result);
    };

    const options: RequestOptions = {
      hostname: upstream.hostname,
      port: upstream.port,
      path: `${upstream.pathPrefix}/models`,
      method: 'GET',
      headers,
    };

    // Build the request FIRST: `http.request` can throw synchronously (e.g.
    // ERR_INVALID_CHAR for a credential holding a newline or a non-Latin1
    // character). Arming the timer before this point would leave an uncleared
    // timer behind on that throw, whose callback dereferenced an `req` that
    // never existed (TDZ error in a timer callback — an uncaught exception
    // that kills the proxy ~timeoutMs later). Best-effort contract: resolve
    // `{ok:false}` instead of rejecting.
    let req: ReturnType<typeof sendUpstreamRequest>;
    try {
      req = sendUpstreamRequest(upstream.protocol, options, (res) => {
        // Bytes, counted as the decoded chunks arrive. `res.setEncoding('utf8')`
        // hands out strings, and `StringDecoder` holds back a multibyte
        // character split across packets until it can complete it, so
        // `Buffer.byteLength` of the chunks equals the wire bytes except for
        // one trailing partial character (≤ 3 bytes). The cap is exact to that
        // margin, and it is enforced HERE — while the body streams in, before
        // any `JSON.parse`, never after.
        let bytes = 0;
        let body = '';
        let overflowed = false;
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          if (overflowed) return;
          bytes += Buffer.byteLength(chunk, 'utf8');
          if (bytes > MODELS_RESPONSE_MAX_BYTES) {
            // Stop reading and drop the body: never parse, never echo it.
            overflowed = true;
            body = '';
            res.destroy();
            req.destroy();
            settle({ ok: false, ids: [] });
            return;
          }
          body += chunk;
        });
        res.on('end', () => {
          if (overflowed) return; // already settled; body was discarded
          try {
            const parsed: unknown = JSON.parse(body);
            const data = isRecord(parsed) && Array.isArray(parsed.data) ? parsed.data : [];
            const ids: string[] = data
              .map((m: unknown) => (isRecord(m) && typeof m.id === 'string' ? m.id : null))
              .filter((id: string | null): id is string => id !== null);
            settle({ ok: true, ids });
          } catch {
            settle({ ok: false, ids: [] });
          }
        });
        res.on('error', () => settle({ ok: false, ids: [] }));
      });
    } catch {
      settle({ ok: false, ids: [] });
      return;
    }

    timer = setTimeout(() => {
      // Destroy first so the socket, and any in-flight read, is released;
      // the resulting 'error'/'close' finds `settled` already true.
      req.destroy();
      settle({ ok: false, ids: [] });
    }, timeoutMs);

    req.on('error', () => settle({ ok: false, ids: [] }));
    req.end();
  });
}

/** How short a probe may be before it counts as "unreachable" rather than
 *  "slow": forge is usually a local/LAN vLLM box, so the common failure is
 *  "not running at all", not a cold start. Kept short on purpose — GET
 *  /v1/models must never wait 4s on a box that isn't there (it used to). */
export const FORGE_MODEL_PROBE_TIMEOUT_MS = 1500;

export const ENDPOINT_MODEL_PROBE_TIMEOUT_MS = 4000;

/**
 * Hard cap on a `/models` response body, in BYTES, enforced while the chunks
 * arrive — before any `JSON.parse`. A model list from a local vLLM/Ollama box
 * is kilobytes; 1 MiB is three orders of magnitude of headroom.
 *
 * Why a cap and not just the deadline: the absolute deadline bounds TIME, not
 * MEMORY. A server answering with an endless body would keep `body += chunk`
 * growing — hundreds of MB over a 1.5s window — until the timer fired. The cap
 * makes the memory ceiling independent of the server's behaviour, which is what
 * keeps the time budget honest.
 *
 * On overflow the request is destroyed and the probe resolves `{ok:false}`
 * WITHOUT echoing any of the body (a body is untrusted and may hold secrets).
 */
export const MODELS_RESPONSE_MAX_BYTES = 1024 * 1024;

/** Budget for one GET /v1/endpoints health probe of a NAMED endpoint.
 *  Deliberately equal to the /v1/models named-endpoint budget: a server that
 *  answers /models within ENDPOINT_MODEL_PROBE_TIMEOUT_MS must never be
 *  listed by /v1/models and reported `reachable:false` by /v1/endpoints
 *  because health used a tighter timeout. Forge does NOT use this: it keeps
 *  its short FORGE_MODEL_PROBE_TIMEOUT_MS on both surfaces (see
 *  {@link healthProbeTimeoutMs}) — a dead local box must not stall either. */
export const ENDPOINT_HEALTH_PROBE_TIMEOUT_MS = ENDPOINT_MODEL_PROBE_TIMEOUT_MS;

/** The budget a GET /v1/endpoints health probe gives one upstream: forge is a
 *  local/LAN box whose common failure is "not running at all", so it keeps the
 *  short budget it uses in /v1/models; a named endpoint keeps the listing
 *  budget so the two surfaces agree on what "reachable" means. */
export function healthProbeTimeoutMs(id: string): number {
  return id === 'forge' ? FORGE_MODEL_PROBE_TIMEOUT_MS : ENDPOINT_HEALTH_PROBE_TIMEOUT_MS;
}
const ENDPOINT_MODEL_CACHE_TTL_MS = 30_000;
const _endpointProbeCache = new Map<string, { expiresAt: number; result: ModelProbeResult }>();

/** One cache entry per (sanitized forge base URL, credential fingerprint) —
 *  so pointing FORGE_BASE_URL somewhere else, or rotating its credential, in
 *  process misses the old entry instead of serving the previous box's ids.
 *  Negative results are cached too:
 *  an offline forge must not cost a timeout on every /v1/models call.
 *  `expiresAt` is set when the probe RESOLVES, so a window is a full 30s of
 *  cache, not 30s minus the probe's own duration. */
const _forgeProbeCache = new Map<string, { expiresAt: number; result: ModelProbeResult }>();

/** Probes in flight, keyed like the cache above. Concurrent /v1/models calls
 *  during a cold cache share ONE upstream probe instead of stampeding it —
 *  and, on failure, log one warning between them rather than one each. */
const _probeInFlight = new Map<string, Promise<ModelProbeResult>>();

/** Per-key identity of the in-flight probe that owns the entry. Lets a probe
 *  that finishes after a reset (or after a newer probe took the key) avoid
 *  deleting an entry that is no longer its own. */
const _probeTickets = new Map<string, symbol>();

/** Which kind each ticket belongs to, so a per-kind reset can clear only its
 *  own in-flight entries without touching the other kind's. */
const _probeTicketsKind = new Map<symbol, ProbeKind>();

type ProbeKind = 'forge' | 'endpoint';

/** Bumped by every reset. Each probe captures the generation it started in; a
 *  probe that resolves after a reset does NOT write its (now stale) result
 *  into the fresh cache, and does not delete an in-flight entry that a newer
 *  probe may have installed under the same key. */
const _probeGenerations: Record<ProbeKind, number> = { forge: 0, endpoint: 0 };

/**
 * Drop the cached forge probe (all base URLs) — tests, and any future
 * explicit invalidation hook.
 *
 * Scope: this clears the forge cache and any FORGE in-flight probe, and bumps
 * only the forge generation. Named-endpoint entries and in-flight probes are
 * left running — they belong to a different kind (cache keys are namespaced by
 * kind), so invalidating forge must not make concurrent named-endpoint probes
 * discard their result and re-probe. `_probeInFlight`/`_probeTickets` are
 * shared maps, so entries are removed by kind check rather than wholesale.
 */
export function resetForgeModelProbeCache(): void {
  resetProbeKind('forge', _forgeProbeCache);
}

/** Drop the cached named-endpoint probes — same scoping as
 *  {@link resetForgeModelProbeCache}: the forge cache/in-flight probes are
 *  untouched. */
export function resetEndpointModelProbeCache(): void {
  resetProbeKind('endpoint', _endpointProbeCache);
}

/** Clear one kind's cache and in-flight entries, and bump only its generation. */
function resetProbeKind(kind: ProbeKind, cache: Map<string, { expiresAt: number; result: ModelProbeResult }>): void {
  cache.clear();
  for (const [key, ticket] of [..._probeTickets]) {
    if (_probeTicketsKind.get(ticket) === kind) {
      _probeTickets.delete(key);
      _probeTicketsKind.delete(ticket);
      _probeInFlight.delete(key);
    }
  }
  // Belt and braces: the kind map must never outlive its tickets, even if an
  // entry was orphaned by an earlier code path. Prune anything whose ticket is
  // no longer tracked.
  for (const [ticket] of [..._probeTicketsKind]) {
    if (![..._probeTickets.values()].includes(ticket)) _probeTicketsKind.delete(ticket);
  }
  _probeGenerations[kind] += 1;
}

/** Test-only view of the internal probe bookkeeping sizes. Exported so the
 *  regression test can prove `_probeTicketsKind` does not grow per reset. */
export function probeBookkeepingSizes(): { inFlight: number; tickets: number; ticketsKind: number } {
  return { inFlight: _probeInFlight.size, tickets: _probeTickets.size, ticketsKind: _probeTicketsKind.size };
}

/**
 * Cache + in-flight dedup around one probe. `cacheKey` identifies the target
 * conclusively (see the forge key's credential fingerprint); `run` performs
 * the actual upstream request. Both the resolved result and the in-flight
 * promise are shared, so a cold-cache burst costs one request and one warning.
 */
async function cachedProbe(
  cacheKey: string,
  cache: Map<string, { expiresAt: number; result: ModelProbeResult }>,
  kind: ProbeKind,
  run: () => Promise<ModelProbeResult>,
): Promise<ModelProbeResult> {
  const cached = cache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.result;
  const inFlight = _probeInFlight.get(cacheKey);
  if (inFlight) return inFlight;
  const generation = _probeGenerations[kind];
  // Identity of THIS attempt, used so the finally block only ever clears the
  // in-flight entry it installed (a reset plus a newer probe may own it by then).
  const ticket = Symbol(cacheKey);
  const pending = (async (): Promise<ModelProbeResult> => {
    try {
      const result = await run();
      // Deadline computed AFTER the probe resolves. A reset during the probe
      // means this result belongs to a cache generation that no longer exists:
      // return it to THIS caller, but never repopulate the fresh cache with it.
      if (generation === _probeGenerations[kind]) {
        cache.set(cacheKey, { expiresAt: Date.now() + ENDPOINT_MODEL_CACHE_TTL_MS, result });
      }
      return result;
    } finally {
      // Only clear the entry we installed — a reset + newer probe may own it now.
      if (_probeTickets.get(cacheKey) === ticket) {
        _probeTickets.delete(cacheKey);
        _probeTicketsKind.delete(ticket);
        _probeInFlight.delete(cacheKey);
      }
    }
  })();
  _probeTickets.set(cacheKey, ticket);
  _probeTicketsKind.set(ticket, kind);
  _probeInFlight.set(cacheKey, pending);
  return pending;
}

/**
 * Render an upstream as a URL safe to log. Built from the PARSED upstream, so
 * it carries scheme/host/port/path-prefix only — never the userinfo or query
 * of whatever config string produced it. Both are accepted by
 * parseEndpointsConfig (`https://user:secret@host/v1`, `?api_key=…`), and
 * `parseUpstreamUrl` silently drops them, so logging a raw `endpoint.baseUrl`
 * would put a secret in the log while the request itself never carried it.
 * Mirrors upstream-status.ts's EndpointHealth.baseUrl.
 */
export function sanitizedUpstreamUrl(upstream: ConfigurableUpstream): string {
  return `${upstream.protocol}://${upstream.hostname}:${upstream.port}${upstream.pathPrefix}`;
}

/**
 * Origin only — `scheme://host[:port]`, no path prefix.
 *
 * Log-safe by construction: the parts come from a parsed upstream (never a raw
 * config string), and it excludes every field a caller could have put a secret
 * in — no id, no pathname, no query, no fragment, no userinfo. Probe warnings
 * print this and nothing else about the target; the endpoint's identity is
 * available from GET /v1/endpoints, which is authenticated.
 */
export function sanitizedUpstreamOrigin(upstream: ConfigurableUpstream): string {
  return `${upstream.protocol}://${upstream.hostname}:${upstream.port}`;
}

/**
 * Warn when a probe failed. Called from the shared probe, so a cold-cache
 * burst produces exactly one line per key per 30s window — no longer once per
 * requesting call. GET /v1/models is called often (every client discovery);
 * an unreachable local server is expected and stays visible through GET
 * /v1/endpoints' `reachable:false`. `baseUrl` must already be sanitized
 * ({@link sanitizedUpstreamUrl}), never the raw config value.
 */
function warnEndpointUnreachable(upstream: ConfigurableUpstream): void {
  // Origin only: no endpoint id, pathname, query, fragment or userinfo. A model
  // server's id and path prefix are configuration, and configuration can hold
  // a token; the warning's job is to say "a probed server did not answer", and
  // which one is answerable from the authenticated GET /v1/endpoints.
  console.warn(`[llm-endpoint] Model server at ${sanitizedUpstreamOrigin(upstream)} did not answer its /models probe — its models are left out of /v1/models; see GET /v1/endpoints for health.`);
}

/**
 * Unambiguous cache/in-flight key for one probe target.
 *
 * Concatenating "forge baseUrl + fingerprint" and "id|baseUrl + fingerprint"
 * let two different targets produce the SAME string (the report's collision:
 * forge baseUrl `http://host:80/v1|http://named:80/v1` vs the named endpoint
 * id `http://host:80/v1` with baseUrl `http://named:80/v1`, both with no
 * credential). Because `_probeInFlight` is shared, that also let one server's
 * in-flight result be handed to the other. A JSON array with an explicit kind
 * prefix is unambiguous by construction — every component is quoted and
 * comma-separated, so no component content can forge a field boundary.
 */
function probeCacheKey(
  kind: 'forge' | 'endpoint',
  target: string,
  cred: UpstreamCredential | undefined,
  extra?: string,
): string {
  return JSON.stringify(extra === undefined ? [kind, target, credentialFingerprint(cred)] : [kind, target, extra, credentialFingerprint(cred)]);
}

/** Stable, non-reversible fingerprint of a credential, for cache keys only —
 *  never the secret itself. A rotated FORGE_API_KEY must not keep serving the
 *  previous key's (possibly negative) result for the rest of the window. */
function credentialFingerprint(cred: UpstreamCredential | undefined): string {
  const value = cred?.value ?? '';
  if (!value) return 'none';
  return `#${createHash('sha256').update(value).digest('hex').slice(0, 16)}`;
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
 * Cached for 30s per (sanitized base URL, credential fingerprint) — negative
 * results included — with a short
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
  const baseUrl = sanitizedUpstreamUrl(forge);
  const cred = await resolveUpstreamCredential('forge');
  // Base URL AND credential: either can change in-process (env), and neither
  // change may be answered from the other's cache entry.
  const key = probeCacheKey('forge', baseUrl, cred);
  return cachedProbe(key, _forgeProbeCache, 'forge', async () => {
    const result = await probeOpenAiModels(forge, cred, FORGE_MODEL_PROBE_TIMEOUT_MS);
    if (!result.ok) warnEndpointUnreachable(forge);
    return result;
  });
}

/**
 * Live GET `<baseUrl>/models` for one file-configured endpoint, for merging
 * into GET /v1/models as `<id>/<model>` (same idea as fetchForgeModelIds,
 * generalized to N endpoints). Cached for 30s per (endpoint id, sanitized
 * baseUrl, credential fingerprint) — so an edited baseUrl or a rotated
 * credential is re-probed instead of answered from the old entry. A client may
 * probe several named endpoints in quick succession (each model listed under
 * its own endpoint), so an uncached fan-out would multiply upstream
 * round-trips on every /v1/models call.
 */
export async function probeFileEndpointModels(endpoint: EndpointConfig): Promise<ModelProbeResult> {
  const upstream = parseUpstreamUrl(endpoint.baseUrl);
  if (!upstream) {
    // Config-invalid at load time; nothing to probe, no warning (the config
    // error is already reported by the endpoints-file loader).
    return { ok: false, ids: [] };
  }
  const cred = await resolveUpstreamCredential(endpoint.id);
  // Same reasoning as forge: the id alone would serve a stale list across a
  // baseUrl/apiKey edit, so both are part of the key. Keyed on the SANITIZED
  // URL plus the credential fingerprint — not the raw config string, whose
  // userinfo/query never reach the request and must not sit in a key either.
  const key = probeCacheKey('endpoint', endpoint.id, cred, sanitizedUpstreamUrl(upstream));
  return cachedProbe(key, _endpointProbeCache, 'endpoint', async () => {
    const result = await probeOpenAiModels(upstream, cred, ENDPOINT_MODEL_PROBE_TIMEOUT_MS);
    if (!result.ok) warnEndpointUnreachable(upstream);
    return result;
  });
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

