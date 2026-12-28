/**
 * Boot autostart retries for stable tunnels: transient failures are retried
 * with growing, bounded, jittered delays (honouring Retry-After), permanent
 * failures are not, one tunnel never blocks another, provisioned starts are
 * spaced, and pending retries are cancelled by stop/delete/start/shutdown.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { TunnelRegistry } from "../tunnels/registry.js"
import { ProvisionerError } from "../remote-providers/cloudflare-provisioned.js"
import {
  classifyBootStartError,
  bootRetryDelayMs,
  resolveBootRetryOptions,
} from "../tunnels/boot-retry.js"
import type { ProviderStartOptions, RemoteProvider } from "../remote-providers/types.js"

interface StartCall {
  key: string
  at: number
}

interface Rec {
  starts: StartCall[]
  stops: number
}

function mockProvider(rec: Rec, handler: (opts: ProviderStartOptions, n: number) => unknown): RemoteProvider {
  return {
    id: "mock",
    async start(opts) {
      rec.starts.push({ key: opts.tunnel?.key ?? "", at: Date.now() })
      const result = await handler(opts, rec.starts.length)
      if (result instanceof Error) throw result
      const host = opts.tunnel?.hostnames[0] ?? "retry.example.test"
      return { publicUrl: `https://${host}`, pid: 4242, tunnelId: "remote-1", hostnames: [host] }
    },
    async stop() {
      rec.stops += 1
    },
  }
}

function fixture(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    id: "tun_prov",
    name: "relay",
    provider: "cloudflare-provisioned",
    targetHost: "127.0.0.1",
    targetPort: 4000,
    publicUrl: "https://relay.example.test",
    status: "stopped",
    pid: null,
    createdAt: "2026-01-01T00:00:00Z",
    hostname: "relay.example.test",
    hostnames: ["relay.example.test"],
    tunnelId: "remote-1",
    access: "public",
    autostart: true,
    ...overrides,
  }
}

const live: TunnelRegistry[] = []
let tmp: string

function writeTunnels(tunnels: Array<Record<string, unknown>>, file = "tunnels.json"): string {
  const path = join(tmp, file)
  writeFileSync(path, JSON.stringify({ savedAt: "2026-01-01T00:00:00Z", tunnels }))
  return path
}

const FAST_RETRY = {
  maxRetries: 5,
  baseDelayMs: 100,
  maxDelayMs: 800,
  random: () => 0.5,
  provisionedSpacingMs: 0,
}

function makeRegistry(
  rec: Rec,
  handler: (opts: ProviderStartOptions, n: number) => unknown,
  opts: Partial<ConstructorParameters<typeof TunnelRegistry>[0]> = {},
  persistPath = "unused.json",
): TunnelRegistry {
  const reg = new (class extends TunnelRegistry {
    protected override async pickProviderForTest(): Promise<RemoteProvider> {
      return mockProvider(rec, handler)
    }
  })({
    persistPath: persistPath.startsWith("/") ? persistPath : join(tmp, persistPath),
    workspace: tmp,
    bootRetry: FAST_RETRY,
    ...opts,
  })
  live.push(reg)
  return reg
}

const ok = { ok: true }
const rateLimited = () =>
  new ProvisionerError(429, "rate_limited", "cloudflare-provisioned: provision failed (429): too many requests")

async function flush(n = 100): Promise<void> {
  for (let i = 0; i < n; i++) await new Promise<void>(resolve => setImmediate(resolve))
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "tunnel-boot-retry-"))
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] })
})

afterEach(async () => {
  await Promise.allSettled(live.splice(0).map(r => r.shutdown()))
  vi.useRealTimers()
  rmSync(tmp, { recursive: true, force: true })
})

describe("boot autostart retries", () => {
  it("429 then success: schedules a retry with status/retryAt, then comes up", async () => {
    const path = writeTunnels([fixture({})])
    const rec: Rec = { starts: [], stops: 0 }
    const reg = makeRegistry(rec, (_o, n) => (n === 1 ? rateLimited() : ok), {}, path)

    await reg.restoreOnBoot()
    expect(rec.starts).toHaveLength(1)
    let desc = reg.get("tun_prov")!
    expect(desc.status).toBe("error")
    expect(desc.retryAt).toBeTruthy()
    expect(desc.retryAttempt).toBe(1)
    expect(desc.lastError).toMatch(/429|too many requests/)
    expect(Date.parse(desc.retryAt!)).toBeGreaterThan(Date.now())

    // 100ms * 0.75 = 75ms with random() = 0.5
    await vi.advanceTimersByTimeAsync(74)
    await flush()
    expect(rec.starts).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    await flush()
    expect(rec.starts).toHaveLength(2)
    desc = reg.get("tun_prov")!
    expect(desc.status).toBe("active")
    expect(desc.publicUrl).toBe("https://relay.example.test")
    expect(desc.retryAt).toBeUndefined()
    expect(desc.retryAttempt).toBeUndefined()
    expect(rec.stops).toBe(0)
  })

  it("honours Retry-After when the provider gives one", async () => {
    const path = writeTunnels([fixture({})])
    const rec: Rec = { starts: [], stops: 0 }
    const limited = new ProvisionerError(429, "rate_limited", "too many requests", undefined, 5_000)
    const reg = makeRegistry(rec, (_o, n) => (n === 1 ? limited : ok), {}, path)

    await reg.restoreOnBoot()
    const at = Date.parse(reg.get("tun_prov")!.retryAt!)
    expect(at).toBe(Date.now() + 5_000)

    await vi.advanceTimersByTimeAsync(4_999)
    await flush()
    expect(rec.starts).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    await flush()
    expect(rec.starts).toHaveLength(2)
    expect(reg.get("tun_prov")?.status).toBe("active")
  })

  it("permanent errors (4xx, bad config) are not retried", async () => {
    const path = writeTunnels([
      fixture({ id: "tun_403", name: "forbidden", hostname: "f.example.test", hostnames: ["f.example.test"] }),
      fixture({ id: "tun_429", name: "limited", hostname: "t.example.test", hostnames: ["t.example.test"] }),
    ])
    const rec: Rec = { starts: [], stops: 0 }
    const seen = new Map<string, number>()
    const reg = makeRegistry(
      rec,
      o => {
        const host = o.tunnel?.hostnames[0] ?? ""
        const n = (seen.get(host) ?? 0) + 1
        seen.set(host, n)
        if (host === "f.example.test") {
          return new ProvisionerError(403, "forbidden", "cloudflare-provisioned: provision failed (403): forbidden")
        }
        return n === 1 ? rateLimited() : ok
      },
      {},
      path,
    )

    await reg.restoreOnBoot()
    expect(rec.starts).toHaveLength(2)
    const desc = reg.get("tun_403")!
    expect(desc.status).toBe("error")
    expect(desc.retryAt).toBeUndefined()
    expect(desc.retryAttempt).toBeUndefined()
    expect(reg.get("tun_429")?.retryAt).toBeTruthy()

    await vi.advanceTimersByTimeAsync(60_000)
    await flush()
    expect(rec.starts).toHaveLength(3)
    expect(reg.get("tun_403")?.status).toBe("error")
    expect(seen.get("f.example.test")).toBe(1)
    expect(reg.get("tun_429")?.status).toBe("active")

    // bad configuration is permanent too
    const path2 = writeTunnels(
      [fixture({ id: "tun_cfg", name: "cfg", hostname: "c.example.test", hostnames: ["c.example.test"] })],
      "cfg.json",
    )
    const rec2: Rec = { starts: [], stops: 0 }
    const reg2 = makeRegistry(
      rec2,
      () => new Error("cloudflare-provisioned is not configured: run setup_tunnel_provider with provisionerUrl"),
      {},
      path2,
    )
    await reg2.restoreOnBoot()
    await vi.advanceTimersByTimeAsync(60_000)
    await flush()
    expect(rec2.starts).toHaveLength(1)
    expect(reg2.get("tun_cfg")?.retryAt).toBeUndefined()
  })

  it("stop during the wait cancels the pending retry (no duplicate process)", async () => {
    const path = writeTunnels([fixture({})])
    const rec: Rec = { starts: [], stops: 0 }
    const reg = makeRegistry(rec, (_o, n) => (n === 1 ? rateLimited() : ok), {}, path)

    await reg.restoreOnBoot()
    expect(reg.get("tun_prov")?.retryAt).toBeTruthy()
    await reg.stop("tun_prov")
    expect(reg.get("tun_prov")?.status).toBe("stopped")
    expect(reg.get("tun_prov")?.retryAt).toBeUndefined()

    await vi.advanceTimersByTimeAsync(60_000)
    await flush()
    expect(rec.starts).toHaveLength(1)
    expect(reg.get("tun_prov")?.status).toBe("stopped")
  })

  it("delete, manual start and shutdown cancel a pending retry", async () => {
    const path = writeTunnels([
      fixture({ id: "tun_del", name: "del", hostname: "d.example.test", hostnames: ["d.example.test"] }),
      fixture({ id: "tun_man", name: "man", hostname: "m.example.test", hostnames: ["m.example.test"] }),
      fixture({ id: "tun_shut", name: "shut", hostname: "s.example.test", hostnames: ["s.example.test"] }),
    ])
    const rec: Rec = { starts: [], stops: 0 }
    const reg = makeRegistry(rec, (_o, n) => (n <= 3 ? rateLimited() : ok), {}, path)

    await reg.restoreOnBoot()
    expect(rec.starts).toHaveLength(3)
    expect(reg.get("tun_del")?.retryAt).toBeTruthy()

    await reg.delete("tun_del")
    expect(reg.get("tun_del")).toBeUndefined()

    const manual = await reg.start("tun_man")
    expect(manual.status).toBe("active")
    expect(manual.retryAt).toBeUndefined()

    await reg.shutdown()
    await vi.advanceTimersByTimeAsync(60_000)
    await flush()
    expect(rec.starts).toHaveLength(4) // 3 boot attempts + 1 manual start, no retry fired
    expect(reg.get("tun_shut")?.retryAt).toBeUndefined()
  })

  it("one failing tunnel never blocks another, and only the transient one retries", async () => {
    const path = writeTunnels([
      fixture({ id: "tun_bad", name: "bad", hostname: "bad.example.test", hostnames: ["bad.example.test"] }),
      fixture({ id: "tun_good", name: "good", hostname: "good.example.test", hostnames: ["good.example.test"] }),
    ])
    const rec: Rec = { starts: [], stops: 0 }
    const reg = makeRegistry(
      rec,
      (o, n) => {
        if (o.tunnel?.hostnames[0] === "bad.example.test") return n === 1 ? rateLimited() : ok
        return ok
      },
      {},
      path,
    )

    await reg.restoreOnBoot()
    expect(rec.starts).toHaveLength(2)
    expect(reg.get("tun_good")).toMatchObject({
      status: "active",
      publicUrl: "https://good.example.test",
    })
    const bad = reg.get("tun_bad")!
    expect(bad.status).toBe("error")
    expect(bad.retryAt).toBeTruthy()

    await vi.advanceTimersByTimeAsync(75)
    await flush()
    expect(rec.starts).toHaveLength(3)
    expect(reg.get("tun_bad")).toMatchObject({ status: "active", publicUrl: "https://bad.example.test" })
    expect(reg.get("tun_bad")?.retryAt).toBeUndefined()
    expect(reg.get("tun_good")?.status).toBe("active")
  })

  it("spaces cloudflare-provisioned boot starts instead of firing them in one burst", async () => {
    const path = writeTunnels([
      fixture({ id: "tun_p1", name: "p1", hostname: "p1.example.test", hostnames: ["p1.example.test"] }),
      fixture({ id: "tun_p2", name: "p2", hostname: "p2.example.test", hostnames: ["p2.example.test"] }),
    ])
    const rec: Rec = { starts: [], stops: 0 }
    const reg = makeRegistry(rec, () => ok, { bootRetry: { ...FAST_RETRY, provisionedSpacingMs: 250 } }, path)

    const boot = reg.restoreOnBoot()
    await flush()
    expect(rec.starts).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(249)
    await flush()
    expect(rec.starts).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    await flush()
    await boot
    expect(rec.starts).toHaveLength(2)
    expect(rec.starts[1]!.at - rec.starts[0]!.at).toBe(250)
    expect(reg.get("tun_p1")?.status).toBe("active")
    expect(reg.get("tun_p2")?.status).toBe("active")
  })

  it("never logs a credential secret while scheduling a retry", async () => {
    const path = writeTunnels([fixture({})])
    const rec: Rec = { starts: [], stops: 0 }
    const logs: string[] = []
    const secret = "sk-super-secret-key-123"
    const reg = makeRegistry(
      rec,
      () =>
        new ProvisionerError(
          429,
          "rate_limited",
          `too many requests (Authorization: Bearer ${secret}) for ${secret}`,
        ),
      {
        onLog: line => logs.push(line),
        readCreds: async () => ({ provisionerUrl: "https://api.example.test", apiKey: secret }),
      },
      path,
    )

    await reg.restoreOnBoot()
    expect(logs.some(l => l.includes("retry scheduled"))).toBe(true)
    const joined = logs.join("\n")
    expect(joined).not.toContain(secret)
    expect(reg.get("tun_prov")?.lastError ?? "").not.toContain(secret)
    expect(joined).toContain("[redacted]")
  })

  it("gives up after the bounded number of retries and clears retry status", async () => {
    const path = writeTunnels([fixture({})])
    const rec: Rec = { starts: [], stops: 0 }
    const reg = makeRegistry(
      rec,
      () => rateLimited(),
      { bootRetry: { ...FAST_RETRY, maxRetries: 2, baseDelayMs: 100, random: () => 1 } },
      path,
    )

    await reg.restoreOnBoot()
    expect(rec.starts).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(100)
    // attempt 1 retry (100ms * 1)
    await flush()
    expect(rec.starts).toHaveLength(2)
    expect(reg.get("tun_prov")?.retryAttempt).toBe(2)
    await vi.advanceTimersByTimeAsync(200) // attempt 2 retry (200ms * 1)
    await flush()
    expect(rec.starts).toHaveLength(3)
    expect(reg.get("tun_prov")?.retryAt).toBeUndefined()
    await vi.advanceTimersByTimeAsync(60_000)
    await flush()
    expect(rec.starts).toHaveLength(3)
    expect(reg.get("tun_prov")?.status).toBe("error")
  })
})

describe("boot retry policy helpers", () => {
  it("classifies transient (429/5xx/network) vs permanent (4xx/config) errors", () => {
    expect(classifyBootStartError(Object.assign(new Error("slow down"), { status: 429 })).transient).toBe(true)
    expect(classifyBootStartError(Object.assign(new Error("boom"), { status: 503 })).transient).toBe(true)
    expect(classifyBootStartError(Object.assign(new Error("forbidden"), { status: 403 })).transient).toBe(false)
    expect(classifyBootStartError(new ProvisionerError(402, "payment_required", "subscribe")).transient).toBe(false)
    expect(
      classifyBootStartError(
        new Error("cloudflare-provisioned is not configured: run setup_tunnel_provider"),
      ).transient,
    ).toBe(false)
    const fetchFailed = new TypeError("fetch failed", {
      cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:443"), { code: "ECONNREFUSED" }),
    })
    expect(classifyBootStartError(fetchFailed).transient).toBe(true)
    expect(
      classifyBootStartError(Object.assign(new Error("too many requests"), { retryAfterMs: 1234 })),
    ).toEqual({ transient: true, retryAfterMs: 1234 })
  })

  it("backoff grows, is bounded and jittered, and Retry-After wins", () => {
    const cfg = resolveBootRetryOptions({ baseDelayMs: 100, maxDelayMs: 1_000, random: () => 0.5 })
    const delays = [1, 2, 3, 4, 5, 6].map(a => bootRetryDelayMs(a, undefined, cfg))
    expect(delays[0]).toBe(75)
    for (let i = 1; i < delays.length; i++) {
      expect(delays[i]!).toBeGreaterThanOrEqual(delays[i - 1]!)
      expect(delays[i]!).toBeLessThanOrEqual(1_000)
    }
    expect(delays[3]).toBeGreaterThan(delays[1]!)
    const low = resolveBootRetryOptions({ baseDelayMs: 100, random: () => 0 })
    const high = resolveBootRetryOptions({ baseDelayMs: 100, random: () => 1 })
    expect(bootRetryDelayMs(1, undefined, low)).toBe(50)
    expect(bootRetryDelayMs(1, undefined, high)).toBe(100)
    expect(bootRetryDelayMs(1, 4_321, cfg)).toBe(4_321)
  })
})
