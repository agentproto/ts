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
      return { publicUrl: `https://${host}`, pid: 987_654_242, tunnelId: "remote-1", hostnames: [host] }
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

function makeHeldPickRegistry(
  rec: Rec,
  handler: (opts: ProviderStartOptions, n: number) => unknown,
  path: string,
  holdOnCall = 2,
) {
  let release!: () => void
  const gate = new Promise<void>(resolve => {
    release = resolve
  })
  let picks = 0
  const reg = new (class extends TunnelRegistry {
    protected override async pickProviderForTest(): Promise<RemoteProvider> {
      picks += 1
      if (picks === holdOnCall) await gate
      return mockProvider(rec, handler)
    }
  })({
    persistPath: path,
    workspace: tmp,
    bootRetry: FAST_RETRY,
  })
  live.push(reg)
  return { reg, release, picks: () => picks }
}

async function flush(n = 100): Promise<void> {
  for (let i = 0; i < n; i++) await new Promise<void>(resolve => setImmediate(resolve))
}

// Wait for real I/O without moving the fake retry clock.
async function waitForState(check: () => boolean): Promise<void> {
  const deadline = performance.now() + 2_000
  while (!check() && performance.now() < deadline) await flush(1)
  expect(check()).toBe(true)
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
    await waitForState(() => reg.get("tun_prov")?.status === "active")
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
    await waitForState(() => reg.get("tun_prov")?.status === "active")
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
    // The retry attempt runs real workspace I/O (`mkdir`) between the fake
    // timer firing and `provider.start`; wait for the observable state instead
    // of assuming a fixed number of event-loop turns covers that I/O.
    await waitForState(() => reg.get("tun_429")?.status === "active")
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
    await waitForState(() => reg.get("tun_bad")?.status === "active")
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
    await waitForState(() => reg.get("tun_p1")?.status === "active")
    await flush(1)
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

  it("network down for 10 minutes: slow retries keep going and the tunnel starts by itself", async () => {
    const path = writeTunnels([fixture({})])
    const rec: Rec = { starts: [], stops: 0 }
    const logs: string[] = []
    const start = Date.now()
    const networkError = () =>
      new TypeError("fetch failed", {
        cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:443"), {
          code: "ECONNREFUSED",
        }),
      })
    const reg = makeRegistry(
      rec,
      () => (Date.now() - start < 10 * 60_000 ? networkError() : ok),
      {
        onLog: line => logs.push(line),
        bootRetry: {
          maxRetries: 5,
          baseDelayMs: 1_000,
          maxDelayMs: 60_000,
          slowDelayMs: 300_000,
          random: () => 0.5,
          provisionedSpacingMs: 0,
        },
      },
      path,
    )

    await reg.restoreOnBoot()
    expect(rec.starts).toHaveLength(1)
    expect(reg.get("tun_prov")?.status).toBe("error")

    let steps = 0
    while (reg.get("tun_prov")?.status !== "active" && Date.now() - start < 16 * 60_000 && steps < 100) {
      steps += 1
      const retryAttempt = reg.get("tun_prov")?.retryAttempt
      const retryAt = reg.get("tun_prov")?.retryAt
      await vi.advanceTimersByTimeAsync(30_000)
      if (retryAt && Date.parse(retryAt) <= Date.now()) {
        await waitForState(() => {
          const desc = reg.get("tun_prov")
          return desc?.status === "active" || (desc?.retryAttempt ?? 0) > (retryAttempt ?? 0)
        })
      }
    }
    expect(reg.get("tun_prov")?.status).toBe("active")
    const elapsed = Date.now() - start
    expect(elapsed).toBeGreaterThanOrEqual(10 * 60_000)
    expect(elapsed).toBeLessThanOrEqual(10 * 60_000 + 300_000)
    expect(rec.starts.length).toBeGreaterThanOrEqual(7)
    expect(reg.get("tun_prov")?.retryAt).toBeUndefined()
    expect(logs.some(l => l.includes("fast retries exhausted"))).toBe(true)
  })

  it("does not repeat a log line on every slow retry", async () => {
    const path = writeTunnels([fixture({})])
    const rec: Rec = { starts: [], stops: 0 }
    const logs: string[] = []
    const reg = makeRegistry(
      rec,
      () => rateLimited(),
      {
        onLog: line => logs.push(line),
        bootRetry: {
          maxRetries: 2,
          baseDelayMs: 100,
          maxDelayMs: 400,
          slowDelayMs: 1_000,
          random: () => 0.5,
          provisionedSpacingMs: 0,
        },
      },
      path,
    )

    const advanceRetry = async (delay: number, completedAttempts: number) => {
      await vi.advanceTimersByTimeAsync(delay)
      // Provider startup includes real filesystem I/O. Wait for the next retry
      // to be scheduled before advancing the fake clock again.
      await waitForState(() => reg.get("tun_prov")?.retryAttempt === completedAttempts)
    }

    await reg.restoreOnBoot()
    await advanceRetry(75, 2)
    await advanceRetry(150, 3)
    expect(rec.starts).toHaveLength(3)
    expect(logs.filter(l => l.includes("fast retries exhausted")).length).toBe(1)

    const logsBefore = logs.length
    const startsBefore = rec.starts.length
    await advanceRetry(750, 4)
    await advanceRetry(750, 5)
    expect(rec.starts).toHaveLength(startsBefore + 2)
    expect(logs.length).toBe(logsBefore)
    expect(reg.get("tun_prov")?.status).toBe("error")
    expect(reg.get("tun_prov")?.retryAt).toBeTruthy()
  })

  for (const action of ["stop", "delete", "start"] as const) {
    it(`${action} during an in-flight retry attempt supersedes the pending attempt`, async () => {
      const path = writeTunnels([fixture({})])
      const rec: Rec = { starts: [], stops: 0 }
      const { reg, release, picks } = makeHeldPickRegistry(
        rec,
        (_o, n) => (n === 1 ? rateLimited() : ok),
        path,
      )

      await reg.restoreOnBoot()
      expect(rec.starts).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(75)
      await waitForState(() => picks() === 2) // retry is suspended inside pickProviderForTest

      if (action === "stop") await reg.stop("tun_prov")
      else if (action === "delete") await reg.delete("tun_prov")
      else await reg.start("tun_prov")

      release()
      await flush(20)
      expect(rec.starts).toHaveLength(action === "start" ? 2 : 1)
      if (action === "stop") {
        expect(reg.get("tun_prov")?.status).toBe("stopped")
        expect(reg.get("tun_prov")?.retryAt).toBeUndefined()
      } else if (action === "delete") {
        expect(reg.get("tun_prov")).toBeUndefined()
      } else {
        expect(reg.get("tun_prov")).toMatchObject({ status: "active", pid: 987_654_242 })
      }
    })
  }

  for (const action of ["stop", "delete", "start"] as const) {
    it(`${action} during an in-flight initial boot attempt supersedes the pending attempt`, async () => {
      const path = writeTunnels([fixture({})])
      const rec: Rec = { starts: [], stops: 0 }
      const { reg, release, picks } = makeHeldPickRegistry(rec, () => ok, path, 1)

      const boot = reg.restoreOnBoot()
      await waitForState(() => picks() === 1)
      expect(rec.starts).toHaveLength(0)

      if (action === "stop") await reg.stop("tun_prov")
      else if (action === "delete") await reg.delete("tun_prov")
      else await reg.start("tun_prov")

      release()
      await boot
      expect(rec.starts).toHaveLength(action === "start" ? 1 : 0)
      if (action === "stop") {
        expect(reg.get("tun_prov")?.status).toBe("stopped")
        expect(reg.get("tun_prov")?.retryAt).toBeUndefined()
      } else if (action === "delete") {
        expect(reg.get("tun_prov")).toBeUndefined()
      } else {
        expect(reg.get("tun_prov")).toMatchObject({ status: "active", pid: 987_654_242 })
      }
    })
  }

  it("cleans up a late boot result without changing a newer manual start", async () => {
    const rec: Rec = { starts: [], stops: 0 }
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const reg = makeRegistry(rec, (_opts, n) => n === 1 ? gate : ok, {}, writeTunnels([fixture({})]))

    const boot = reg.restoreOnBoot()
    await waitForState(() => rec.starts.length === 1)
    await reg.stop("tun_prov")
    const started = await reg.start("tun_prov")
    release()
    await boot

    expect(reg.get("tun_prov")).toEqual(started)
    expect(rec.starts).toHaveLength(2)
    expect(rec.stops).toBe(2)
  })

  it("stop during an in-flight initial start that fails leaves stopped, not error", async () => {
    const path = writeTunnels([fixture({})])
    const rec: Rec = { starts: [], stops: 0 }
    let fail!: () => void
    const failure = new Promise<Error>(resolve => {
      fail = () => resolve(rateLimited())
    })
    const reg = makeRegistry(rec, () => failure, {}, path)

    const boot = reg.restoreOnBoot()
    await waitForState(() => rec.starts.length === 1)
    await reg.stop("tun_prov")
    fail()
    await boot
    expect(rec.starts).toHaveLength(1)
    expect(reg.get("tun_prov")).toMatchObject({ status: "stopped" })
    expect(reg.get("tun_prov")?.lastError).toBeUndefined()
    expect(reg.get("tun_prov")?.retryAt).toBeUndefined()
  })

  it("cancelled in-flight retry failure leaves the descriptor stopped, not error", async () => {
    const path = writeTunnels([fixture({})])
    const rec: Rec = { starts: [], stops: 0 }
    let fail!: () => void
    const failure = new Promise<Error>(resolve => {
      fail = () => resolve(rateLimited())
    })
    const reg = makeRegistry(
      rec,
      (_o, n) => (n === 1 ? rateLimited() : failure),
      {},
      path,
    )

    await reg.restoreOnBoot()
    await vi.advanceTimersByTimeAsync(75)
    await waitForState(() => rec.starts.length === 2) // retry is in flight inside provider.start

    await reg.stop("tun_prov")
    fail()
    await flush(20)
    expect(rec.starts).toHaveLength(2)
    expect(reg.get("tun_prov")).toMatchObject({ status: "stopped" })
    expect(reg.get("tun_prov")?.lastError).toBeUndefined()
    expect(reg.get("tun_prov")?.retryAt).toBeUndefined()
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
    expect(
      classifyBootStartError(Object.assign(new Error("operation aborted"), { name: "AbortError" })).transient,
    ).toBe(false)
    expect(
      classifyBootStartError(Object.assign(new Error("operation timed out"), { name: "TimeoutError" })).transient,
    ).toBe(true)
  })

  it("backoff grows fast then slows to a bounded jittered pace, and Retry-After wins", () => {
    const cfg = resolveBootRetryOptions({
      maxRetries: 5,
      baseDelayMs: 100,
      maxDelayMs: 1_000,
      slowDelayMs: 300_000,
      random: () => 0.5,
    })
    const fast = [1, 2, 3, 4, 5].map(a => bootRetryDelayMs(a, undefined, cfg))
    expect(fast[0]).toBe(75)
    for (let i = 1; i < fast.length; i++) {
      expect(fast[i]!).toBeGreaterThanOrEqual(fast[i - 1]!)
      expect(fast[i]!).toBeLessThanOrEqual(1_000)
    }
    expect(fast[3]).toBeGreaterThan(fast[1]!)
    // after the fast phase, retries continue at the slow capped pace
    expect(bootRetryDelayMs(6, undefined, cfg)).toBe(225_000)
    expect(bootRetryDelayMs(60, undefined, cfg)).toBe(225_000)
    const low = resolveBootRetryOptions({ baseDelayMs: 100, slowDelayMs: 300_000, random: () => 0 })
    const high = resolveBootRetryOptions({ baseDelayMs: 100, slowDelayMs: 300_000, random: () => 1 })
    expect(bootRetryDelayMs(1, undefined, low)).toBe(50)
    expect(bootRetryDelayMs(1, undefined, high)).toBe(100)
    expect(bootRetryDelayMs(6, undefined, low)).toBe(150_000)
    expect(bootRetryDelayMs(6, undefined, high)).toBe(300_000)
    expect(bootRetryDelayMs(1, 4_321, cfg)).toBe(4_321)
  })
})
