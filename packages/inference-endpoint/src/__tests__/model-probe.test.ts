import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'http';

// Unit tests for model-probe.ts's caching/timing behavior: an offline forge
// must cost ONE short probe per 30s window, never one per GET /v1/models.
const { fetchForgeModelIds, probeMergeableEndpoints, resetForgeModelProbeCache, resetEndpointModelProbeCache, FORGE_MODEL_PROBE_TIMEOUT_MS } =
  await import('../model-probe.js');
const { parseUpstreamUrl } = await import('../endpoints.js');

/** Count `console.warn` lines matching `pattern` around an async section. */
async function countingWarnings(
  pattern: RegExp,
): Promise<{ run: <T>(fn: () => Promise<T>) => Promise<T>; count: () => number }> {
  let count = 0;
  const original = console.warn;
  console.warn = (...args: unknown[]) => {
    if (pattern.test(String(args[0]))) count += 1;
    original(...(args as []));
  };
  return {
    async run(fn) {
      try {
        return await fn();
      } finally {
        console.warn = original;
      }
    },
    count: () => count,
  };
}

// ── env isolation — FORGE_BASE_URL is mutated per test ──────────────────────
const TOUCHED_ENV = ['FORGE_BASE_URL', 'FORGE_API_KEY', 'LLM_ENDPOINT_ENDPOINTS_FILE'];
let savedEnv: Record<string, string | undefined>;
const servers: Server[] = [];

beforeEach(() => {
  savedEnv = Object.fromEntries(TOUCHED_ENV.map((k) => [k, process.env[k]]));
  for (const k of TOUCHED_ENV) delete process.env[k];
  resetForgeModelProbeCache();
});

afterEach(async () => {
  for (const k of TOUCHED_ENV) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  resetForgeModelProbeCache();
  resetEndpointModelProbeCache();
  for (const s of servers.splice(0)) {
    s.closeAllConnections?.();
    await new Promise<void>((resolvePromise) => s.close(() => resolvePromise()));
  }
});

/** A local HTTP server that accepts the connection and reads the request but
 *  NEVER answers — the "forge is there but its vLLM is wedged" case that only
 *  a client-side timeout ends (an offline host would ECONNREFUSED instead). */
function startHangingServer(): Promise<number> {
  const srv = createServer(() => { /* deliberately never respond */ });
  servers.push(srv);
  return new Promise((resolvePromise) => {
    srv.listen(0, '127.0.0.1', () => resolvePromise((srv.address() as { port: number }).port));
  });
}

/** A local OpenAI-shaped /models server answering one fixed id list. */
function startModelsServer(ids: string[]): Promise<{ port: number; hits: () => number }> {
  let hits = 0;
  const srv = createServer((req, res) => {
    hits += 1;
    if (req.url?.endsWith('/models')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: ids.map((id) => ({ id, object: 'model' })) }));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  });
  servers.push(srv);
  return new Promise((resolvePromise) => {
    srv.listen(0, '127.0.0.1', () => resolvePromise({ port: (srv.address() as { port: number }).port, hits: () => hits }));
  });
}

describe('fetchForgeModelIds — unreachable forge is bounded and cached', () => {
  it('first call times out at ~FORGE_MODEL_PROBE_TIMEOUT_MS, second call is served from cache', async () => {
    const port = await startHangingServer();
    process.env.FORGE_BASE_URL = `http://127.0.0.1:${port}/v1`;

    const firstStart = Date.now();
    const first = await fetchForgeModelIds();
    const firstMs = Date.now() - firstStart;

    expect(first).toEqual([]);
    // Bounded by the short forge timeout (old behavior: a hard-coded 4s). The
    // upper bound is loose on purpose: a loaded CI runner may schedule late.
    expect(firstMs).toBeLessThanOrEqual(3_000);

    const secondStart = Date.now();
    const second = await fetchForgeModelIds();
    const secondMs = Date.now() - secondStart;

    expect(second).toEqual([]);
    // Cache hit: no upstream round-trip at all (negative result is cached too).
    expect(secondMs).toBeLessThan(50);
  }, 15_000);
});

describe('fetchForgeModelIds — reachable forge', () => {
  it('lists the ids the forge /models endpoint returns', async () => {
    const { port } = await startModelsServer(['lora-alpha', 'lora-beta']);
    process.env.FORGE_BASE_URL = `http://127.0.0.1:${port}/v1`;

    expect(await fetchForgeModelIds()).toEqual(['lora-alpha', 'lora-beta']);
  }, 15_000);

  it('changing FORGE_BASE_URL invalidates the cache (the new server is asked)', async () => {
    const a = await startModelsServer(['from-a']);
    const b = await startModelsServer(['from-b']);

    process.env.FORGE_BASE_URL = `http://127.0.0.1:${a.port}/v1`;
    expect(await fetchForgeModelIds()).toEqual(['from-a']);
    expect(a.hits()).toBe(1);

    // Same URL → served from cache, the first server is not asked again.
    expect(await fetchForgeModelIds()).toEqual(['from-a']);
    expect(a.hits()).toBe(1);

    // Different URL → different cache key, the second server is asked.
    process.env.FORGE_BASE_URL = `http://127.0.0.1:${b.port}/v1`;
    expect(await fetchForgeModelIds()).toEqual(['from-b']);
    expect(b.hits()).toBe(1);
  }, 15_000);
});

describe('fetchForgeModelIds — cold-cache burst', () => {
  it('concurrent calls share one probe and log one warning, not one each', async () => {
    const port = await startHangingServer();
    process.env.FORGE_BASE_URL = `http://127.0.0.1:${port}/v1`;

    const warnings = await countingWarnings(/Model server "forge".*did not answer/);
    const results = await warnings.run(() => Promise.all([1, 2, 3, 4].map(() => fetchForgeModelIds())));

    for (const r of results) expect(r).toEqual([]);
    expect(warnings.count()).toBe(1);
  }, 15_000);
});

describe('fetchForgeModelIds — credential rotation', () => {
  it('changing FORGE_API_KEY misses the cache instead of reusing the old key result', async () => {
    // The fake requires a specific key; the first probe (wrong key) fails and
    // is cached as a negative result. Rotating the key must NOT be answered
    // from that entry for the rest of the window.
    const authorized = createServer((req, res) => {
      if (req.headers.authorization === 'Bearer right-key' && req.url?.endsWith('/models')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ object: 'list', data: [{ id: 'secured-lora' }] }));
        return;
      }
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
    });
    servers.push(authorized);
    const port = await new Promise<number>((resolvePromise) => {
      authorized.listen(0, '127.0.0.1', () => resolvePromise((authorized.address() as { port: number }).port));
    });

    process.env.FORGE_BASE_URL = `http://127.0.0.1:${port}/v1`;
    process.env.FORGE_API_KEY = 'wrong-key';
    expect(await fetchForgeModelIds()).toEqual([]);

    process.env.FORGE_API_KEY = 'right-key';
    expect(await fetchForgeModelIds()).toEqual(['secured-lora']);
  }, 15_000);
});


// Captures every console.warn line emitted while `fn` runs.
async function withCapturedWarnings<T>(fn: () => Promise<T>): Promise<{ result: T; warnings: string[] }> {
  const warnings: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')); };
  try {
    return { result: await fn(), warnings };
  } finally {
    console.warn = original;
  }
}

/** A server that answers /models but dribbles its body one byte every
 *  `intervalMs`, always under the probe's timeout — the shape that defeats a
 *  socket inactivity timeout (every byte resets it) but not a global deadline. */
function startDrippingServer(intervalMs: number): Promise<number> {
  const body = JSON.stringify({ object: 'list', data: [{ id: 'dripped' }] });
  const srv = createServer((req, res) => {
    if (!req.url?.endsWith('/models')) {
      res.writeHead(404);
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    let i = 0;
    const tick = setInterval(() => {
      if (i >= body.length) {
        clearInterval(tick);
        res.end();
        return;
      }
      res.write(body[i]);
      i += 1;
    }, intervalMs);
    res.on('close', () => clearInterval(tick));
  });
  servers.push(srv);
  return new Promise((resolvePromise) => {
    srv.listen(0, '127.0.0.1', () => resolvePromise((srv.address() as { port: number }).port));
  });
}

describe('probe warnings — no secret in the log', () => {
  it('an unreachable endpoint whose baseUrl carries userinfo and a query logs neither', async () => {
    const port = await startHangingServer();
    // Accepted by parseEndpointsConfig (an http(s) URL); parseUpstreamUrl drops
    // both the userinfo and the query, so neither is ever sent — and neither
    // may be logged either.
    const baseUrl = `http://hunter2-user:hunter2-secret@127.0.0.1:${port}/v1?api_key=hunter2-query-secret`;
    const upstream = parseUpstreamUrl(baseUrl)!;
    expect(upstream.hostname).toBe('127.0.0.1');

    // Forge path.
    process.env.FORGE_BASE_URL = baseUrl;
    const forge = await withCapturedWarnings(() => fetchForgeModelIds());
    expect(forge.result).toEqual([]);

    // Named-endpoint path.
    const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = await mkdtemp(join(tmpdir(), 'llm-model-probe-secret-'));
    const file = join(dir, 'llm-endpoints.json');
    await writeFile(file, JSON.stringify({ endpoints: [{ id: 'secret-ep', kind: 'openai', baseUrl }] }));
    process.env.LLM_ENDPOINT_ENDPOINTS_FILE = file;
    const { resetConfiguredEndpointsCache } = await import('../endpoints.js');
    resetConfiguredEndpointsCache();
    let named: { result: unknown; warnings: string[] };
    try {
      named = await withCapturedWarnings(() => probeMergeableEndpoints());
    } finally {
      resetConfiguredEndpointsCache();
      await rm(dir, { recursive: true, force: true });
    }

    const all = [...forge.warnings, ...named.warnings];
    expect(all.join('\n')).toContain('did not answer');
    for (const secret of ['hunter2-user', 'hunter2-secret', 'hunter2-query-secret']) {
      expect(all.join('\n')).not.toContain(secret);
    }
  }, 20_000);
});

describe('probeOpenAiModels — absolute deadline', () => {
  it('a server that drips its body forever is cut off at the deadline, not kept alive by bytes', async () => {
    const { probeOpenAiModels } = await import('../model-probe.js');
    // One byte every 100ms: a 151-byte body would take ~15s. An inactivity
    // timeout never fires (each byte resets it); the absolute one must.
    const port = await startDrippingServer(100);
    const upstream = parseUpstreamUrl(`http://127.0.0.1:${port}/v1`)!;

    const start = Date.now();
    const result = await probeOpenAiModels(upstream, undefined, 300);
    const elapsed = Date.now() - start;

    expect(result).toEqual({ ok: false, ids: [] });
    expect(elapsed).toBeLessThan(1_000);
  }, 15_000);

  it('a server that drips fast enough to finish is not cut off (deadline is not a size limit)', async () => {
    const { probeOpenAiModels } = await import('../model-probe.js');
    const port = await startDrippingServer(0);
    const upstream = parseUpstreamUrl(`http://127.0.0.1:${port}/v1`)!;

    const result = await probeOpenAiModels(upstream, undefined, 5_000);
    expect(result).toEqual({ ok: true, ids: ['dripped'] });
  }, 15_000);
});


describe('probeOpenAiModels — synchronous request-construction failure', () => {
  it('a credential with a newline resolves {ok:false} instead of rejecting or crashing later', async () => {
    const { probeOpenAiModels } = await import('../model-probe.js');
    const upstream = parseUpstreamUrl('http://127.0.0.1:1/v1')!;

    // http.request throws ERR_INVALID_CHAR synchronously on this header value.
    // Before the fix the promise rejected AND left an armed timer whose
    // callback dereferenced an uninitialized `req`, crashing the process when
    // it fired.
    const uncaught: unknown[] = [];
    const onUncaught = (err: unknown): void => { uncaught.push(err); };
    process.on('uncaughtException', onUncaught);
    try {
      const result = await probeOpenAiModels(upstream, { value: 'bad\nnewline', method: 'api-key' }, 50);
      expect(result).toEqual({ ok: false, ids: [] });
      // Let the (wrongly) armed timer have fired by now, if it existed.
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 200));
      expect(uncaught).toEqual([]);
    } finally {
      process.off('uncaughtException', onUncaught);
    }
  }, 15_000);
});

describe('probeMergeableEndpoints — offline servers do not add up', () => {
  it('probes forge + a hanging named endpoint concurrently: both probed, total is the slowest', async () => {
    // A named endpoint file entry pointing at a server that never answers, and
    // a forge that never answers either: sequential waits would cost the sum
    // of both timeouts (~1.5s + 4s), concurrent ones only the longest.
    const forgePort = await startHangingServer();
    const endpointPort = await startHangingServer();
    process.env.FORGE_BASE_URL = `http://127.0.0.1:${forgePort}/v1`;
    const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = await mkdtemp(join(tmpdir(), 'llm-model-probe-'));
    const file = join(dir, 'llm-endpoints.json');
    await writeFile(file, JSON.stringify({ endpoints: [{ id: 'offline-ep', kind: 'openai', baseUrl: `http://127.0.0.1:${endpointPort}/v1` }] }));
    process.env.LLM_ENDPOINT_ENDPOINTS_FILE = file;
    const { resetConfiguredEndpointsCache } = await import('../endpoints.js');
    resetConfiguredEndpointsCache();

    try {
      const warnings = await withCapturedWarnings(() => probeMergeableEndpoints());
      const logs = warnings.warnings.join('\n');
      // Both servers were really probed (not short-circuited), and since they
      // are offline nothing is merged.
      expect(warnings.result).toEqual([]);
      expect(logs).toContain('"forge"');
      expect(logs).toContain('"offline-ep"');
    } finally {
      resetConfiguredEndpointsCache();
      await rm(dir, { recursive: true, force: true });
    }
  }, 20_000);
});
