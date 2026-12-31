import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'http';

// Unit tests for model-probe.ts's caching/timing behavior: an offline forge
// must cost ONE short probe per 30s window, never one per GET /v1/models.
const { fetchForgeModelIds, probeMergeableEndpoints, resetForgeModelProbeCache, FORGE_MODEL_PROBE_TIMEOUT_MS } =
  await import('../model-probe.js');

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

describe('probeMergeableEndpoints — offline servers do not add up', () => {
  it('probes forge + a hanging named endpoint concurrently, total time ≈ one forge timeout', async () => {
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
      const start = Date.now();
      const probes = await probeMergeableEndpoints();
      const elapsed = Date.now() - start;
      // Nothing answered → nothing to merge, and no error thrown.
      expect(probes).toEqual([]);
      // Concurrent: bounded by the SLOWEST probe (4s), not the sum (~5.5s).
      // Loose bound so a loaded runner does not turn this into a flake test.
      expect(elapsed).toBeLessThan(5_000);
      expect(elapsed).toBeGreaterThanOrEqual(FORGE_MODEL_PROBE_TIMEOUT_MS);
    } finally {
      resetConfiguredEndpointsCache();
      await rm(dir, { recursive: true, force: true });
    }
  }, 20_000);
});
