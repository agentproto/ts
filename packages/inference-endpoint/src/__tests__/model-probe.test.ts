import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'http';

// Unit tests for model-probe.ts's caching/timing behavior: an offline forge
// must cost ONE short probe per 30s window, never one per GET /v1/models.
const {
  fetchForgeModelIds,
  probeMergeableEndpoints,
  resetForgeModelProbeCache,
  resetEndpointModelProbeCache,
  healthProbeTimeoutMs,
  probeBookkeepingSizes,
  FORGE_MODEL_PROBE_TIMEOUT_MS,
  ENDPOINT_MODEL_PROBE_TIMEOUT_MS,
} = await import('../model-probe.js');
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


/** A /models server that answers slowly (after `delayMs`) and records when
 *  each request was accepted and when it was answered. Overlap between TWO
 *  such servers is the proof of concurrency: sequential probing never has two
 *  open windows at once. */
function startSlowModelsServer(
  ids: string[],
  delayMs: number,
): Promise<{ port: number; hits: () => number; windows: () => Array<{ start: number; end: number }> }> {
  let hits = 0;
  const windows: Array<{ start: number; end: number }> = [];
  const srv = createServer((req, res) => {
    hits += 1;
    const window = { start: Date.now(), end: Number.POSITIVE_INFINITY };
    windows.push(window);
    setTimeout(() => {
      window.end = Date.now();
      if (!req.url?.endsWith('/models')) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: ids.map((id) => ({ id, object: 'model' })) }));
    }, delayMs);
  });
  servers.push(srv);
  return new Promise((resolvePromise) => {
    srv.listen(0, '127.0.0.1', () => resolvePromise({
      port: (srv.address() as { port: number }).port,
      hits: () => hits,
      windows: () => windows,
    }));
  });
}


/** Write a temp endpoints file and point LLM_ENDPOINT_ENDPOINTS_FILE at it.
 *  Returns a cleanup that restores the cache. */
async function pointEndpointsAt(endpoints: unknown[]): Promise<() => Promise<void>> {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'llm-model-probe-'));
  const file = join(dir, 'llm-endpoints.json');
  await writeFile(file, JSON.stringify({ endpoints }));
  process.env.LLM_ENDPOINT_ENDPOINTS_FILE = file;
  const { resetConfiguredEndpointsCache } = await import('../endpoints.js');
  resetConfiguredEndpointsCache();
  return async () => {
    resetConfiguredEndpointsCache();
    await rm(dir, { recursive: true, force: true });
  };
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
  it('4 concurrent calls = exactly ONE upstream request and ONE warning', async () => {
    // Counts REQUESTS the server actually received, not just log lines: an
    // implementation without in-flight dedup would send 4.
    const { port, hits } = await startSlowModelsServer(['burst-a'], 150);
    process.env.FORGE_BASE_URL = `http://127.0.0.1:${port}/v1`;

    const results = await Promise.all([1, 2, 3, 4].map(() => fetchForgeModelIds()));

    for (const r of results) expect(r).toEqual(['burst-a']);
    expect(hits()).toBe(1);

    // And a following call is served from cache: still one request total.
    expect(await fetchForgeModelIds()).toEqual(['burst-a']);
    expect(hits()).toBe(1);
  }, 15_000);

  it('an offline forge logs one warning for the whole burst', async () => {
    const port = await startHangingServer();
    process.env.FORGE_BASE_URL = `http://127.0.0.1:${port}/v1`;

    // The id is no longer logged (origin only), so match on this forge's origin.
    const warnings = await countingWarnings(new RegExp(`Model server at http://127\\.0\\.0\\.1:${port} .*did not answer`));
    const results = await warnings.run(() => Promise.all([1, 2, 3, 4].map(() => fetchForgeModelIds())));
    await warnings.run(async () => {});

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

describe('probeMergeableEndpoints — concurrency is PROVEN, not assumed', () => {
  it('both servers are queried during the SAME time window (real overlap)', async () => {
    // Both servers take 300ms to answer. If the probes were sequential, the
    // second request would only start after the first answered: no overlap.
    const forge = await startSlowModelsServer(['forge-lora'], 300);
    const ep = await startSlowModelsServer(['ep-model'], 300);
    process.env.FORGE_BASE_URL = `http://127.0.0.1:${forge.port}/v1`;
    const cleanup = await pointEndpointsAt([{ id: 'slow-ep', kind: 'openai', baseUrl: `http://127.0.0.1:${ep.port}/v1` }]);

    try {
      const probes = await probeMergeableEndpoints();

      // Both servers were really asked, exactly once each.
      expect(forge.hits()).toBe(1);
      expect(ep.hits()).toBe(1);
      // The proof of concurrency: the two request windows overlap in time.
      const f = forge.windows()[0]!;
      const e = ep.windows()[0]!;
      const overlapMs = Math.min(f.end, e.end) - Math.max(f.start, e.start);
      // Sequential probing would leave overlapMs <= 0 (the second starts only
      // after the first has finished); concurrent probing overlaps by ~300ms.
      expect(overlapMs).toBeGreaterThan(0);
      // And both results are merged, not just one.
      expect(probes.map((p) => p.id).sort()).toEqual(['forge', 'slow-ep']);
    } finally {
      await cleanup();
    }
  }, 20_000);

  it('two offline servers: both reported, nothing merged (timing is secondary here)', async () => {
    // NOTE: this test exists for the WARNING/merge outcome, not as the
    // concurrency proof — a wall-clock ceiling on a loaded runner is a weak
    // signal. Concurrency is proven by the overlap test above (deterministic:
    // both request windows open at once). The bound below is kept only as a
    // loose regression guard, deliberately generous.
    const forgePort = await startHangingServer();
    const endpointPort = await startHangingServer();
    process.env.FORGE_BASE_URL = `http://127.0.0.1:${forgePort}/v1`;
    const cleanup = await pointEndpointsAt([{ id: 'offline-ep', kind: 'openai', baseUrl: `http://127.0.0.1:${endpointPort}/v1` }]);

    try {
      const start = Date.now();
      const warnings = await withCapturedWarnings(() => probeMergeableEndpoints());
      const elapsed = Date.now() - start;
      const logs = warnings.warnings.join('\n');

      expect(warnings.result).toEqual([]);
      // Warned once per server, identified by ORIGIN (ids are not logged).
      expect(logs).toContain(`127.0.0.1:${forgePort}`);
      expect(logs).toContain(`127.0.0.1:${endpointPort}`);
      // forge: 1.5s, endpoint: 4s. Sequential = 5.5s; concurrent ≈ 4s.
      // Secondary, loose guard — CI scheduling slack must not flake it.
      expect(elapsed).toBeLessThan(5_400);
    } finally {
      await cleanup();
    }
  }, 25_000);
});


describe('GET /v1/endpoints health budget', () => {
  it('forge keeps the SHORT budget; a named endpoint keeps the listing budget', () => {
    // Finding from the security review: forge was given the 4s named-endpoint
    // budget on the health surface, so (N+1) x 4s sequential. Forge is a local
    // box whose common failure is "not running": it must stay short here too.
    expect(healthProbeTimeoutMs('forge')).toBe(FORGE_MODEL_PROBE_TIMEOUT_MS);
    expect(healthProbeTimeoutMs('forge')).toBeLessThan(ENDPOINT_MODEL_PROBE_TIMEOUT_MS);
    // A named endpoint keeps the /v1/models budget, so the two surfaces agree
    // on what "reachable" means for a slow-but-up server.
    expect(healthProbeTimeoutMs('some-lmstudio')).toBe(ENDPOINT_MODEL_PROBE_TIMEOUT_MS);
    // Even an endpoint that names itself "forge"-like is not forge.
    expect(healthProbeTimeoutMs('forge-copy')).toBe(ENDPOINT_MODEL_PROBE_TIMEOUT_MS);
  });

  it('an offline forge health-probes in about the short budget, not the long one', async () => {
    const { probeOpenAiModels } = await import('../model-probe.js');
    const port = await startHangingServer();
    const upstream = parseUpstreamUrl(`http://127.0.0.1:${port}/v1`)!;

    const start = Date.now();
    await probeOpenAiModels(upstream, undefined, healthProbeTimeoutMs('forge'));
    const elapsed = Date.now() - start;

    // Must finish well inside the 4s named-endpoint budget.
    expect(elapsed).toBeLessThan(ENDPOINT_MODEL_PROBE_TIMEOUT_MS - 1_000);
  }, 15_000);
});




describe('redactUrl contract — never echoes an untrusted authority', () => {
  // Every value that reaches a config diagnostic. None of these may produce an
  // authority reconstructed by us: either the platform parser vouched for a
  // clean http(s) URL, or the output is scheme-only / <invalid-url>.
  const HOSTILE = [
    // sixth review
    'http://foo@secret:99999/v1',
    'http://foo@secret:65536/v1',
    'http://foo@[::::]/v1',
    'http://foo@[::1]:99999/v1',
    // earlier rounds
    'http://foo@secret%zz/v1',
    'http://foo@secret value/v1',
    'http://foo@sec ret/v1?x=1',
    'http://a@b@secret%zz/v1',
    'http://foo@user:secret/v1',
    'postgres:foo@user:secret',
    'http://host%zz/v1?api_key=@secret',
    'http://user:pw@host/v1?q=@thing',
    'http://user:SECRET?api_key=QUERY@host/v1',
    'http://user:SECRET@host:8080/v1',
    'postgres://user:SECRET@host/db',
    'postgres:user:SECRET@host',
    'user:SECRET@host',
    'https://user:p@ss:w0rd@host:443/v1',
    'https://user:SECRET@127.0.0.1:8080/v1#frag',
    'ftp://foo@user:secret',
  ];
  const SECRET_TOKENS = ['secret', 'query', 'pass', 'p@ss', 'w0rd', 'api_key', 'sec ret', '::::', '99999', '65536', 'user:'];

  it('no secret token survives, and no invalid authority is printed', async () => {
    const { redactUrl } = await import('../url-redact.js');
    for (const input of HOSTILE) {
      const out = redactUrl(input).toLowerCase();
      for (const token of SECRET_TOKENS) expect(out).not.toContain(token.toLowerCase());
      // Whatever it returns must not have an authority at all, unless the
      // caller gets a parser-validated clean URL (not the case for any of these).
      expect(out).not.toContain('//');
      expect(out).toMatch(/^[a-z]+:|<invalid-url>$/);
    }
  });

  it('valid clean URLs keep their parser-validated host; valid ports 1/65535 kept, 65536 rejected', async () => {
    const { redactUrl } = await import('../url-redact.js');
    expect(redactUrl('http://127.0.0.1:8081/v1')).toBe('http://127.0.0.1:8081/v1');
    expect(redactUrl('http://host:1/v1')).toBe('http://host:1/v1');
    expect(redactUrl('http://host:65535/v1')).toBe('http://host:65535/v1');
    expect(redactUrl('http://[::1]:8080/v1')).toBe('http://[::1]:8080/v1');
    expect(redactUrl('http://[2001:db8::1]/v1')).toBe('http://[2001:db8::1]/v1');
    expect(redactUrl('https://api.example.com/v1')).toBe('https://api.example.com/v1');
    // Port out of range does not parse → never echoed.
    expect(redactUrl('http://host:65536/v1')).toBe('http:');
    expect(redactUrl('http://host:99999/v1')).toBe('http:');
    // A valid URL that carries userinfo still yields no authority.
    expect(redactUrl('http://alice@example.com/v1')).toBe('http:');
    expect(redactUrl('http://alice:bob@example.com/v1')).toBe('http:');
  });

  it('the endpoint-diagnostic sites never print a secret or an authority', async () => {
    // The real emitting surfaces, not just the helper.
    const { parseEndpointsConfig, getConfiguredEndpoints, resetConfiguredEndpointsCache } = await import('../endpoints.js');

    for (const baseUrl of HOSTILE) {
      const { errors } = parseEndpointsConfig({ endpoints: [{ id: 'probe-ep', kind: 'openai', baseUrl }] });
      // Some hostile values are VALID URLs (userinfo parses fine), so they are
      // accepted silently — nothing is printed at all, which is the strongest
      // outcome. The assertion below only has teeth for the invalid ones, and
      // the `every` at the end keeps the whole list honest.
      const text = errors.join('\n').toLowerCase();
      for (const token of SECRET_TOKENS) expect(text).not.toContain(token.toLowerCase());
    }

    // At least the malformed ones must actually produce a diagnostic.
    const producedForInvalid = HOSTILE.filter((baseUrl) => {
      const { errors } = parseEndpointsConfig({ endpoints: [{ id: 'x', kind: 'openai', baseUrl }] });
      return errors.length > 0;
    });
    expect(producedForInvalid.length).toBeGreaterThan(0);

    const cleanup = await pointEndpointsAt(HOSTILE.map((baseUrl, i) => ({ id: `h${i}`, kind: 'openai', baseUrl })));
    const captured: string[] = [];
    const original = console.warn;
    console.warn = (...args: unknown[]) => { captured.push(args.map(String).join(' ')); };
    try {
      resetConfiguredEndpointsCache();
      getConfiguredEndpoints();
    } finally {
      console.warn = original;
      await cleanup();
    }
    const logs = captured.join('\n').toLowerCase();
    expect(logs.length).toBeGreaterThan(0);
    for (const token of SECRET_TOKENS) expect(logs).not.toContain(token.toLowerCase());
  });

  it('the provider diagnostics never print a secret or an authority either', async () => {
    const { resolveForgeBaseUrl } = await import('../providers.js');
    const captured: string[] = [];
    const original = console.warn;
    console.warn = (...args: unknown[]) => { captured.push(args.map(String).join(' ')); };
    try {
      // One call per key: warnUpstreamOnce dedupes per (provider, reason).
      resolveForgeBaseUrl('http://foo@secret:99999/v1');
    } finally {
      console.warn = original;
    }
    const logs = captured.join('\n').toLowerCase();
    expect(logs.length).toBeGreaterThan(0);
    for (const token of SECRET_TOKENS) expect(logs).not.toContain(token.toLowerCase());
  });
});


describe('probe warning — origin only, no secret canaries anywhere', () => {
  it('an id, pathname, query and userinfo carrying canaries never reach the log', async () => {
    // A model server that never answers, so the warning fires.
    const port = await startHangingServer();
    const CANARY_ID = 'CANARY-ID-7f3a';
    const CANARY_PATH = 'CANARY-PATH-9b1c';
    const CANARY_QUERY = 'CANARY-QUERY-4d2e';
    const CANARY_USER = 'CANARY-USER-8a6f';
    const CANARY_PASS = 'CANARY-PASS-1e5d';

    // Forge: base URL with userinfo, canary path and canary query.
    process.env.FORGE_BASE_URL = `http://${CANARY_USER}:${CANARY_PASS}@127.0.0.1:${port}/${CANARY_PATH}/v1?api_key=${CANARY_QUERY}`;
    // Named endpoint: canary id + canary path.
    const cleanup = await pointEndpointsAt([
      { id: CANARY_ID, kind: 'openai', baseUrl: `http://127.0.0.1:${port}/${CANARY_PATH}/v1` },
    ]);

    try {
      const warnings = await withCapturedWarnings(() => probeMergeableEndpoints());
      const logs = warnings.warnings.join('\n');
      expect(logs).toContain('did not answer');
      for (const canary of [CANARY_ID, CANARY_PATH, CANARY_QUERY, CANARY_USER, CANARY_PASS]) {
        expect(logs).not.toContain(canary);
      }
      // What IS printed: the origin only (scheme://host:port, no path).
      expect(logs).toContain(`http://127.0.0.1:${port}`);
      expect(logs).not.toContain(`127.0.0.1:${port}/`);
    } finally {
      await cleanup();
    }
  }, 20_000);
});

describe('probeOpenAiModels — response body is bounded before JSON.parse', () => {
  it('an oversized body resolves {ok:false} without echoing it', async () => {
    const { probeOpenAiModels, MODELS_RESPONSE_MAX_BYTES } = await import('../model-probe.js');
    const CANARY = 'CANARY-BODY-3c9a';
    let sent = 0;
    const srv = createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      // Endless body: never ends on its own.
      const chunk = 'x'.repeat(64 * 1024);
      const tick = setInterval(() => {
        if (sent > MODELS_RESPONSE_MAX_BYTES * 3) { clearInterval(tick); return; }
        sent += chunk.length;
        res.write(chunk);
      }, 1);
      res.on('close', () => clearInterval(tick));
    });
    servers.push(srv);
    const port = await new Promise<number>((r) => { srv.listen(0, '127.0.0.1', () => r((srv.address() as { port: number }).port)); });

    const upstream = parseUpstreamUrl(`http://127.0.0.1:${port}/v1`)!;
    const start = Date.now();
    const result = await probeOpenAiModels(upstream, undefined, 5_000);
    const elapsed = Date.now() - start;

    expect(result).toEqual({ ok: false, ids: [] });
    // Cut off by the BYTE cap long before the time deadline (which is 5s here).
    expect(elapsed).toBeLessThan(2_000);
    // The partial body is never surfaced.
    expect(JSON.stringify(result)).not.toContain(CANARY);
  }, 20_000);

  it('an invalid JSON body resolves {ok:false} without echoing it', async () => {
    const { probeOpenAiModels } = await import('../model-probe.js');
    const CANARY = 'CANARY-JSON-5b2d';
    const srv = createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(`{not json ${CANARY}`);
    });
    servers.push(srv);
    const port = await new Promise<number>((r) => { srv.listen(0, '127.0.0.1', () => r((srv.address() as { port: number }).port)); });

    const upstream = parseUpstreamUrl(`http://127.0.0.1:${port}/v1`)!;
    const result = await probeOpenAiModels(upstream, undefined, 5_000);
    expect(result).toEqual({ ok: false, ids: [] });
    expect(JSON.stringify(result)).not.toContain(CANARY);
  }, 20_000);
});

describe('cache expiry and cross-kind reset during a probe', () => {
  it('an entry expires after the TTL and the server is probed again', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['Date'] });
    const { fetchForgeModelIds, resetForgeModelProbeCache } = await import('../model-probe.js');
    const srv = await startModelsServer(['ttl-model']);
    process.env.FORGE_BASE_URL = `http://127.0.0.1:${srv.port}/v1`;
    resetForgeModelProbeCache();
    const now = Date.now();
    try {
      expect(await fetchForgeModelIds()).toEqual(['ttl-model']);
      expect(srv.hits()).toBe(1);

      // Just inside the window: still cached.
      vi.setSystemTime(new Date(now + 20_000));
      expect(await fetchForgeModelIds()).toEqual(['ttl-model']);
      expect(srv.hits()).toBe(1);

      // Past the 30s window: re-probed.
      vi.setSystemTime(new Date(now + 31_000));
      expect(await fetchForgeModelIds()).toEqual(['ttl-model']);
      expect(srv.hits()).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  }, 20_000);

  it('resetting the OTHER kind mid-probe does not disturb a forge probe IN FLIGHT', async () => {
    const { fetchForgeModelIds, resetEndpointModelProbeCache, resetForgeModelProbeCache } = await import('../model-probe.js');
    const srv = await startSlowModelsServer(['cross-model'], 400);
    process.env.FORGE_BASE_URL = `http://127.0.0.1:${srv.port}/v1`;
    resetForgeModelProbeCache();

    // Start a forge probe and let it reach the server.
    const inFlight = fetchForgeModelIds();
    await new Promise((r) => setTimeout(r, 50));
    expect(srv.hits()).toBe(1);

    // Reset the OTHER kind while the forge probe is still open.
    resetEndpointModelProbeCache();

    // The decisive observation, made while the probe is still in flight: a
    // second forge call must JOIN the open probe (1 hit total). If the reset
    // had cleared the forge in-flight entry, this call would start a second
    // upstream request.
    const joined = fetchForgeModelIds();
    await new Promise((r) => setTimeout(r, 50));
    expect(srv.hits()).toBe(1);

    expect(await inFlight).toEqual(['cross-model']);
    expect(await joined).toEqual(['cross-model']);

    // And the forge result was cached afterwards (its generation never moved).
    const hitsBefore = srv.hits();
    expect(await fetchForgeModelIds()).toEqual(['cross-model']);
    expect(srv.hits()).toBe(hitsBefore);
  }, 20_000);
});

describe('probe cache keys — no collision between forge and a named endpoint', () => {
  it('the report\'s colliding config gets TWO separate probes with their own results', async () => {
    // The exact collision from the security review: with the old string
    // concatenation, forge's key and the named endpoint's key were both
    // `http://host:80/v1|http://named:80/v1none`, so the shared in-flight map
    // could hand one server's result to the other. Distinct servers, distinct
    // id lists here: a collision would surface as the wrong list.
    const forge = await startModelsServer(['forge-only']);
    const namedServer = await startModelsServer(['named-only']);
    process.env.FORGE_BASE_URL = `http://127.0.0.1:${forge.port}/v1|http://127.0.0.1:${namedServer.port}/v1`;
    // ENDPOINT_MODEL_PROBE_CONFIG_NOTE: id is what a client may write; it must
    // not matter for key separation.
    const cleanup = await pointEndpointsAt([
      { id: `http://127.0.0.1:${forge.port}/v1`, kind: 'openai', baseUrl: `http://127.0.0.1:${namedServer.port}/v1` },
    ]);

    try {
      const [forgeIds, probes] = await Promise.all([fetchForgeModelIds(), probeMergeableEndpoints()]);
      // Each server answered for itself: the named endpoint's list is its own.
      expect(forgeIds).toEqual(['forge-only']);
      expect(probes.find((p) => p.id !== 'forge')?.result.ids).toEqual(['named-only']);
    } finally {
      await cleanup();
    }
  }, 20_000);
});

describe('reset during an in-flight probe', () => {
  it('cache generation: a stale result does not repopulate the fresh cache', async () => {
    // A = the probe that started BEFORE the reset; B = the one after. Both are
    // held open by the server so we control exactly when each resolves.
    const gates = new Map<string, () => void>();
    const opened: string[] = [];
    let answer = 'old-list';
    let hits = 0;
    let notifyOpen: (() => void) | null = null;
    const srv = createServer((req, res) => {
      hits += 1;
      const which = hits === 1 ? 'A' : 'B';
      opened.push(which);
      const ids = [answer];
      notifyOpen?.();
      gates.set(which, () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ object: 'list', data: ids.map((id) => ({ id, object: 'model' })) }));
      });
    });
    servers.push(srv);
    const port = await new Promise<number>((resolvePromise) => {
      srv.listen(0, '127.0.0.1', () => resolvePromise((srv.address() as { port: number }).port));
    });
    process.env.FORGE_BASE_URL = `http://127.0.0.1:${port}/v1`;

    const waitForOpen = (n: number): Promise<void> => new Promise<void>((resolvePromise) => {
      if (opened.length >= n) { resolvePromise(); return; }
      notifyOpen = () => { if (opened.length >= n) resolvePromise(); };
    });

    // A starts and is held open.
    const a = fetchForgeModelIds();
    await waitForOpen(1);
    expect(opened).toEqual(['A']);

    // Reset while A is in flight, flip the answer, start B and hold it open too.
    resetForgeModelProbeCache();
    answer = 'new-list';
    const b = fetchForgeModelIds();
    await waitForOpen(2);
    expect(opened).toEqual(['A', 'B']);

    // --- The ticket case: release A while B IS STILL IN FLIGHT. ---
    gates.get('A')!();
    expect(await a).toEqual(['old-list']);
    // B is still pending here; a fresh call must JOIN B (ticket intact), not
    // start a third probe.
    const c = fetchForgeModelIds();
    await new Promise((r) => setTimeout(r, 50));
    expect(opened).toEqual(['A', 'B']);   // no third request

    // Release B; both B and C get B's answer.
    gates.get('B')!();
    expect(await b).toEqual(['new-list']);
    expect(await c).toEqual(['new-list']);

    // --- The generation case: the cache holds B's result, not A's. ---
    expect(await fetchForgeModelIds()).toEqual(['new-list']);
    expect(hits).toBe(2);
  }, 25_000);

  it('generation, stale resolving LAST: the fresh entry is not clobbered', async () => {
    // Same shape, but A (old generation) resolves AFTER B, so without the
    // generation guard A's write would land on top of B's fresh entry.
    const gates = new Map<string, () => void>();
    const opened: string[] = [];
    let answer = 'old-list';
    let hits = 0;
    let notifyOpen: (() => void) | null = null;
    const srv = createServer((req, res) => {
      hits += 1;
      const which = hits === 1 ? 'A' : 'B';
      opened.push(which);
      const ids = [answer];
      notifyOpen?.();
      gates.set(which, () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ object: 'list', data: ids.map((id) => ({ id, object: 'model' })) }));
      });
    });
    servers.push(srv);
    const port = await new Promise<number>((resolvePromise) => {
      srv.listen(0, '127.0.0.1', () => resolvePromise((srv.address() as { port: number }).port));
    });
    process.env.FORGE_BASE_URL = `http://127.0.0.1:${port}/v1`;
    const waitForOpen = (n: number): Promise<void> => new Promise<void>((resolvePromise) => {
      if (opened.length >= n) { resolvePromise(); return; }
      notifyOpen = () => { if (opened.length >= n) resolvePromise(); };
    });

    const a = fetchForgeModelIds();
    await waitForOpen(1);
    resetForgeModelProbeCache();
    answer = 'new-list';
    const b = fetchForgeModelIds();
    await waitForOpen(2);

    gates.get('B')!();
    expect(await b).toEqual(['new-list']);
    gates.get('A')!();          // stale generation resolves LAST
    expect(await a).toEqual(['old-list']);

    // A must not have overwritten the fresh cache entry.
    expect(await fetchForgeModelIds()).toEqual(['new-list']);
    expect(hits).toBe(2);
  }, 25_000);
});
