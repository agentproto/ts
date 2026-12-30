/**
 * Process identity retry and fail-closed ownership for TunnelRegistry.
 * Fakes only: a mock provider, an injected identity reader and a manual clock.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { TunnelRegistry, type TunnelRegistryOptions } from "../tunnels/registry.js"
import type { ProviderStartOptions, RemoteProvider } from "../remote-providers/types.js"

class ManualClock {
  t = 1_000
  private timers: Array<{ id: number; at: number; fn: () => void }> = []
  private next = 0
  now = (): number => this.t
  after = (ms: number, fn: () => void): (() => void) => {
    const id = ++this.next
    this.timers.push({ id, at: this.t + ms, fn })
    return () => {
      this.timers = this.timers.filter(timer => timer.id !== id)
    }
  }
  pending(): number {
    return this.timers.length
  }
  run(ms: number): void {
    const end = this.t + ms
    for (;;) {
      const due = this.timers.filter(timer => timer.at <= end).sort((a, b) => a.at - b.at)[0]
      if (!due) break
      this.t = Math.max(this.t, due.at)
      this.timers = this.timers.filter(timer => timer.id !== due.id)
      due.fn()
    }
    this.t = end
  }
}

const live: TunnelRegistry[] = []
let tmp: string

function makeRegistry(
  pids: number[],
  extra: Partial<TunnelRegistryOptions> = {},
): { reg: TunnelRegistry; starts: ProviderStartOptions[] } {
  const starts: ProviderStartOptions[] = []
  const makeProvider = (): RemoteProvider => ({
    id: "mock",
    async start(opts) {
      starts.push(opts)
      const pid = pids.shift() ?? 987_654_242
      return { publicUrl: `https://tunnel-${starts.length}.example.test`, pid }
    },
    async stop() {},
  })
  const reg = new (class extends TunnelRegistry {
    protected override async pickProviderForTest(): Promise<RemoteProvider> {
      return makeProvider()
    }
  })({ persistPath: join(tmp, "tunnels.json"), workspace: tmp, isProcessAlive: () => true, ...extra })
  live.push(reg)
  return { reg, starts }
}

function writeTunnels(tunnels: Array<Record<string, unknown>>): string {
  const persistPath = join(tmp, "tunnels.json")
  writeFileSync(persistPath, JSON.stringify({ savedAt: "2026-01-01T00:00:00Z", tunnels }))
  return persistPath
}

function fixture(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "tun_old",
    name: "old",
    provider: "cloudflare-provisioned",
    targetHost: "127.0.0.1",
    targetPort: 4000,
    publicUrl: "https://old.example.test",
    status: "active",
    pid: 987_654_321,
    createdAt: "2026-01-01T00:00:00Z",
    hostname: "old.example.test",
    hostnames: ["old.example.test"],
    tunnelId: "remote-1",
    access: "public",
    autostart: true,
    ...overrides,
  }
}

function persistedIdentityAttached(persistPath: string): boolean {
  if (!existsSync(persistPath)) return false
  const raw = JSON.parse(readFileSync(persistPath, "utf8")) as { tunnels?: Array<{ pidIdentity?: string }> }
  return (raw.tunnels ?? []).some(tunnel => tunnel.pidIdentity !== undefined)
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "tunnel-identity-retry-"))
})

afterEach(async () => {
  await Promise.allSettled(live.splice(0).map(reg => reg.shutdown()))
  rmSync(tmp, { recursive: true, force: true })
})

describe("tunnel process identity retry after a start", () => {
  it("persists the identity when the first read is null and the next one is readable", async () => {
    const clock = new ManualClock()
    const pid = 5_100
    let reads = 0
    const { reg } = makeRegistry([pid], {
      readProcessFingerprint: target => (target === pid ? (++reads === 1 ? null : "connector-id") : null),
      after: clock.after,
      now: clock.now,
      onLog: () => {},
    })

    const created = await reg.create({ provider: "cloudflare-provisioned", targetPort: 4000, public: true })
    expect(created.pid).toBe(pid)
    expect(reg.get(created.id)?.pidIdentity).toBeUndefined()
    expect(persistedIdentityAttached(join(tmp, "tunnels.json"))).toBe(false)

    clock.run(50)
    expect(reg.get(created.id)?.pidIdentity).toBe("connector-id")
    expect(persistedIdentityAttached(join(tmp, "tunnels.json"))).toBe(true)
  })

  it("a process that ended during the wait never lends its pid's next owner to the tunnel", async () => {
    const clock = new ManualClock()
    const pid = 5_150
    let alive = true
    let reads = 0
    const { reg } = makeRegistry([pid], {
      isProcessAlive: () => alive,
      readProcessFingerprint: () => (++reads === 1 ? null : "stranger-id"),
      after: clock.after,
      now: clock.now,
      onLog: () => {},
    })

    const created = await reg.create({ provider: "cloudflare-provisioned", targetPort: 4000, public: true })
    alive = false
    clock.run(50)
    alive = true
    clock.run(10_000)
    expect(reads).toBe(1)
    expect(clock.pending()).toBe(0)
    expect(reg.get(created.id)?.pidIdentity).toBeUndefined()
  })

  it("never readable: no identity, one warning with id and pid only, attempts end", async () => {
    const clock = new ManualClock()
    const pid = 5_200
    let reads = 0
    const warnings: string[] = []
    const { reg } = makeRegistry([pid], {
      readProcessFingerprint: target => {
        if (target === pid) reads++
        return null
      },
      after: clock.after,
      now: clock.now,
      onLog: line => warnings.push(line),
    })

    const created = await reg.create({ provider: "cloudflare-provisioned", targetPort: 4000, public: true })
    expect(reads).toBe(1)
    expect(reg.get(created.id)?.pidIdentity).toBeUndefined()

    clock.run(10_000)
    expect(reg.get(created.id)?.pidIdentity).toBeUndefined()
    expect(reads).toBe(7)
    const identityWarnings = warnings.filter(line => line.includes("identity"))
    expect(identityWarnings).toHaveLength(1)
    expect(identityWarnings[0]).toContain(created.id)
    expect(identityWarnings[0]).toContain(String(pid))
    expect(identityWarnings[0]).not.toContain("https://")
    expect(identityWarnings[0]).not.toContain(created.publicUrl)
    expect(clock.pending()).toBe(0)

    clock.run(10_000)
    expect(reads).toBe(7)
  })

  it.each(["stop", "delete", "shutdown"] as const)(
    "%s during the wait cancels the retries and writes nothing",
    async action => {
      const clock = new ManualClock()
      const pid = 5_300
      let reads = 0
      const { reg } = makeRegistry([pid], {
        readProcessFingerprint: target => {
          if (target === pid) reads++
          return target === pid ? (reads === 1 ? null : "late-id") : null
        },
        after: clock.after,
        now: clock.now,
        onLog: () => {},
      })

      const created = await reg.create({ provider: "cloudflare-provisioned", targetPort: 4000, public: true })
      if (action === "stop") await reg.stop(created.id)
      else if (action === "delete") await reg.delete(created.id)
      else await reg.shutdown()
      expect(clock.pending()).toBe(0)

      clock.run(10_000)
      expect(reads).toBe(1)
      expect(reg.get(created.id)?.pidIdentity).toBeUndefined()
      expect(persistedIdentityAttached(join(tmp, "tunnels.json"))).toBe(false)
    },
  )

  it("restart during the wait cancels the old retries and a late read never writes its identity", async () => {
    const clock = new ManualClock()
    const firstPid = 5_401
    const secondPid = 5_402
    const reads = new Map<number, number>()
    const { reg } = makeRegistry([firstPid, secondPid], {
      readProcessFingerprint: target => {
        const count = (reads.get(target) ?? 0) + 1
        reads.set(target, count)
        if (target === firstPid) return count === 1 ? null : "late-first-id"
        return count === 1 ? null : "second-id"
      },
      after: clock.after,
      now: clock.now,
      onLog: () => {},
    })

    const created = await reg.create({ provider: "cloudflare-provisioned", targetPort: 4000, public: true })
    expect(created.pid).toBe(firstPid)
    await reg.stop(created.id)
    await reg.start(created.id)
    expect(reg.get(created.id)?.pid).toBe(secondPid)
    expect(reg.get(created.id)?.pidIdentity).toBeUndefined()

    clock.run(10_000)
    expect(reads.get(firstPid)).toBe(1)
    expect(reg.get(created.id)?.pidIdentity).toBe("second-id")
    expect(RegExp("late-first-id").test(readFileSync(join(tmp, "tunnels.json"), "utf8"))).toBe(false)
  })
})

describe("a process without a usable identity is never adopted or signalled", () => {
  it("boot restore without a recorded identity warns, leaves the live matching process alone and starts a new connector", async () => {
    const persistPath = writeTunnels([fixture({ id: "tun_boot", pid: 987_654_321 })])
    const kills: number[] = []
    const logged: string[] = []
    const { reg, starts } = makeRegistry([987_654_242], {
      isProcessAlive: pid => pid === 987_654_321,
      readProcessInfo: pid =>
        pid === 987_654_321
          ? { argv: ["/usr/local/bin/cloudflared", "tunnel", "run"], started: "12345" }
          : null,
      readProcessFingerprint: () => null,
      killProcess: pid => void kills.push(pid),
      after: () => () => {},
      now: () => 1_000,
      onLog: line => logged.push(line),
    })

    await reg.restoreOnBoot()

    expect(kills).toEqual([])
    expect(starts).toHaveLength(1)
    expect(reg.get("tun_boot")).toMatchObject({ status: "active", pid: 987_654_242 })
    expect(reg.get("tun_boot")?.pidIdentity).toBeUndefined()
    const warning = logged.find(line => line.includes("no recorded process identity"))
    expect(warning).toContain("tun_boot")
    expect(warning).toContain("987654321")
    expect(warning).not.toContain("cloudflared")
    expect(warning).not.toContain("old.example.test")
  })

  it.each(["different", "unreadable"] as const)(
    "recorded identity %s from the live process: no signal and a fresh start",
    async mode => {
      writeTunnels([fixture({ pid: 987_654_321, pidIdentity: "saved-id" })])
      const kills: number[] = []
      const { reg, starts } = makeRegistry([987_654_242], {
        isProcessAlive: pid => pid === 987_654_321,
        readProcessFingerprint: () => (mode === "different" ? "other-id" : null),
        killProcess: pid => void kills.push(pid),
        after: () => () => {},
        now: () => 1_000,
        onLog: () => {},
      })

      await reg.restoreOnBoot()

      expect(kills).toEqual([])
      expect(starts).toHaveLength(1)
      expect(reg.get("tun_old")).toMatchObject({ status: "active", pid: 987_654_242 })
    },
  )

  it("matching identity: adoption keeps the verified identity and stop signals the process", async () => {
    writeTunnels([fixture({ pid: 987_654_321, pidIdentity: "saved-id" })])
    const kills: Array<{ pid: number; signal?: string }> = []
    let reads = 0
    let liveReading = "saved-id"
    const { reg, starts } = makeRegistry([987_654_242], {
      isProcessAlive: pid => pid === 987_654_321,
      readProcessFingerprint: () => {
        reads++
        return liveReading
      },
      killProcess: (pid, signal) => void kills.push({ pid, signal }),
      after: () => () => {},
      now: () => 1_000,
      onLog: () => {},
    })

    await reg.restoreOnBoot()

    expect(starts).toEqual([])
    expect(reads).toBe(1)
    expect(reg.get("tun_old")).toMatchObject({
      status: "active",
      pid: 987_654_321,
      pidIdentity: "saved-id",
    })

    await reg.stop("tun_old")
    expect(kills).toEqual([{ pid: 987_654_321, signal: "SIGTERM" }])
  })

  it("adoption keeps the identity it verified even when a later read would differ", async () => {
    writeTunnels([fixture({ pid: 987_654_321, pidIdentity: "saved-id" })])
    const kills: Array<{ pid: number; signal?: string }> = []
    let reads = 0
    const { reg } = makeRegistry([987_654_242], {
      isProcessAlive: pid => pid === 987_654_321,
      readProcessFingerprint: () => {
        reads++
        return reads === 1 ? "saved-id" : "changed-id"
      },
      killProcess: (pid, signal) => void kills.push({ pid, signal }),
      after: () => () => {},
      now: () => 1_000,
      onLog: () => {},
    })

    await reg.restoreOnBoot()

    expect(reads).toBe(1)
    expect(reg.get("tun_old")?.pidIdentity).toBe("saved-id")

    await reg.stop("tun_old")
    expect(kills).toEqual([])
  })
})
