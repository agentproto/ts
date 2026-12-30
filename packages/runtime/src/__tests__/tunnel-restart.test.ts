/**
 * Boot restore defaults + `TunnelRegistry.start()` + orphan-process adoption.
 * Fakes only: mock providers behind a TunnelRegistry subclass, no network or
 * real cloudflared process.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { TunnelRegistry, type TunnelDescriptor } from "../tunnels/registry.js"
import {
  commandLineMatchesProvider,
  fingerprintProcess,
  processMatchesProvider,
} from "../tunnels/process-identity.js"
import type { ProviderStartOptions, RemoteProvider } from "../remote-providers/types.js"

interface Rec {
  starts: ProviderStartOptions[]
  stops: number
  log?: string
  healthReason?: string
  fail?: string
  pid?: number
}

function mockProvider(rec: Rec): RemoteProvider {
  return {
    id: "mock",
    async start(opts) {
      rec.starts.push(opts)
      if (rec.log) opts.onLog?.(rec.log)
      if (rec.healthReason) {
        opts.onHealth?.({ state: "degraded", reason: rec.healthReason, checkedAt: "t0" })
      }
      if (rec.fail) throw new Error(rec.fail)
      const key = opts.tunnel?.key ?? "tunnel"
      const host = opts.tunnel?.hostnames[0] ?? `${key.replace(/[^a-z0-9]+/gi, "-")}.example.test`
      return {
        publicUrl: `https://${host}`,
        pid: rec.pid ?? 987_654_242,
        tunnelId: "remote-1",
        hostnames: [host],
      }
    },
    async stop() {
      rec.stops += 1
    },
  }
}

const live: TunnelRegistry[] = []
let tmp: string

function makeRegistry(
  rec: Rec,
  extra: Partial<ConstructorParameters<typeof TunnelRegistry>[0]> = {},
  persistPath = join(tmp, "tunnels.json"),
): TunnelRegistry {
  const reg = new (class extends TunnelRegistry {
    protected override async pickProviderForTest(): Promise<RemoteProvider> {
      return mockProvider(rec)
    }
  })({ persistPath, workspace: tmp, ...extra })
  live.push(reg)
  return reg
}

function writeTunnels(persistPath: string, tunnels: Array<Record<string, unknown>>): void {
  writeFileSync(persistPath, JSON.stringify({ savedAt: "2026-01-01T00:00:00Z", tunnels }))
}

function provisionedFixture(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    id: "tun_legacy",
    name: "legacy",
    provider: "cloudflare-provisioned",
    targetHost: "127.0.0.1",
    targetPort: 4000,
    publicUrl: "https://legacy.example.test",
    status: "active",
    pid: 987654321,
    createdAt: "2026-01-01T00:00:00Z",
    hostname: "legacy.example.test",
    hostnames: ["legacy.example.test"],
    tunnelId: "remote-1",
    access: "public",
    ...overrides,
  }
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "tunnel-restart-"))
})
afterEach(async () => {
  await Promise.allSettled(live.splice(0).map(r => r.shutdown()))
  rmSync(tmp, { recursive: true, force: true })
})

describe("boot restore of stable named/provisioned tunnels", () => {
  it("defaults autostart on for stable providers and relaunches the same tunnel on boot", async () => {
    const rec1: Rec = { starts: [], stops: 0 }
    const reg1 = makeRegistry(rec1)
    const created = await reg1.create({
      provider: "cloudflare-provisioned",
      targetPort: 4000,
      name: "relay",
      hostname: "relay.example.test",
      public: true,
    })
    expect(created.autostart).toBe(true)
    await reg1.shutdown()

    const rec2: Rec = { starts: [], stops: 0 }
    const reg2 = makeRegistry(rec2)
    expect(reg2.get(created.id)?.status).toBe("stopped")
    await reg2.restoreOnBoot()

    expect(rec2.starts).toHaveLength(1)
    expect(rec2.starts[0]!.tunnel?.key).toBe(rec1.starts[0]!.tunnel?.key)
    expect(rec2.starts[0]!.tunnel?.key).toBe(`relay-${created.id.slice(0, 8)}`)
    expect(reg2.get(created.id)).toMatchObject({
      id: created.id,
      status: "active",
      publicUrl: "https://relay.example.test",
      hostname: "relay.example.test",
    })
    expect(reg2.list()).toHaveLength(1)
  })

  it("relaunches a legacy stopped provisioned descriptor with no autostart field", async () => {
    const persistPath = join(tmp, "legacy.json")
    writeTunnels(persistPath, [
      provisionedFixture({
        id: "tun_legacy_inactive",
        status: "stopped",
        pid: null,
        stoppedAt: "2026-01-01T01:00:00Z",
      }),
    ])
    const rec: Rec = { starts: [], stops: 0 }
    const reg = makeRegistry(rec, {}, persistPath)
    await reg.restoreOnBoot()

    expect(rec.starts).toHaveLength(1)
    expect(reg.get("tun_legacy_inactive")).toMatchObject({
      status: "active",
      publicUrl: "https://legacy.example.test",
    })
  })

  it("honors explicit autostart:false across a restart", async () => {
    const rec1: Rec = { starts: [], stops: 0 }
    const reg1 = makeRegistry(rec1)
    const created = await reg1.create({
      provider: "cloudflare-provisioned",
      targetPort: 4000,
      name: "opt-out",
      public: true,
      autostart: false,
    })
    expect(created.autostart).toBe(false)
    await reg1.shutdown()

    const rec2: Rec = { starts: [], stops: 0 }
    const reg2 = makeRegistry(rec2)
    await reg2.restoreOnBoot()
    expect(rec2.starts).toHaveLength(0)
    expect(reg2.get(created.id)?.status).toBe("stopped")
  })

  it("never autostarts a keyed tunnel (its owner re-ensures it on boot)", async () => {
    const rec1: Rec = { starts: [], stops: 0 }
    const reg1 = makeRegistry(rec1)
    const keyed = await reg1.ensureKeyed({
      key: "app.demo.svc.12345678",
      provider: "cloudflare-provisioned",
      targetPort: 8788,
      public: true,
    })
    await reg1.shutdown()

    const rec2: Rec = { starts: [], stops: 0 }
    const reg2 = makeRegistry(rec2)
    await reg2.restoreOnBoot()
    expect(rec2.starts).toHaveLength(0)
    expect(reg2.get(keyed.id)?.status).toBe("stopped")
  })
})

describe("reusing a live cloudflared after an abrupt daemon restart", () => {
  it("adopts a still-alive orphan pid on boot instead of spawning a duplicate", async () => {
    const persistPath = join(tmp, "adopt.json")
    writeTunnels(persistPath, [provisionedFixture({ pid: 987654321 })])
    const rec: Rec = { starts: [], stops: 0 }
    const kills: number[] = []
    const reg = makeRegistry(
      rec,
      {
        isProcessAlive: pid => pid === 987654321,
        isConnectorProcess: pid => pid === 987654321,
        killProcess: pid => void kills.push(pid),
      },
      persistPath,
    )

    expect(reg.get("tun_legacy")?.status).toBe("stopped")
    await reg.restoreOnBoot()

    expect(rec.starts).toHaveLength(0)
    expect(reg.get("tun_legacy")).toMatchObject({
      status: "active",
      pid: 987654321,
      publicUrl: "https://legacy.example.test",
      url: "https://legacy.example.test",
    })
    expect(reg.list()).toHaveLength(1)
    expect(kills).toEqual([])
  })

  it.each(["stop", "delete", "restart"] as const)(
    "%s at the adoption boundary leaves the current descriptor intact",
    async action => {
      const persistPath = join(tmp, "adoption-boundary.json")
      const orphanPid = 987654321
      writeTunnels(persistPath, [provisionedFixture({ pid: orphanPid })])
      const rec: Rec = { starts: [], stops: 0 }
      const kills: number[] = []
      let operation: Promise<unknown> | undefined
      const reg = makeRegistry(rec, {
        isProcessAlive: pid => pid === orphanPid,
        isConnectorProcess: pid => pid === orphanPid,
        killProcess: pid => void kills.push(pid),
        onLog: line => {
          if (!line.includes("reusing running connector")) return
          if (action === "delete") operation = reg.delete("tun_legacy")
          else if (action === "stop") operation = reg.stop("tun_legacy")
          else operation = reg.stop("tun_legacy").then(() => reg.start("tun_legacy"))
        },
      }, persistPath)

      await reg.restoreOnBoot()
      expect(operation).toBeDefined()
      await operation
      expect(kills).toEqual([orphanPid])
      expect(rec.starts).toHaveLength(action === "restart" ? 1 : 0)
      if (action === "delete") expect(reg.get("tun_legacy")).toBeUndefined()
      else if (action === "stop") {
        expect(reg.get("tun_legacy")).toMatchObject({ status: "stopped", pid: null })
        expect(reg.get("tun_legacy")?.url).toBeUndefined()
      } else {
        expect(reg.get("tun_legacy")).toMatchObject({ status: "active", pid: 987_654_242 })
      }
    },
  )

  it("spawns a fresh connector when the persisted pid is gone", async () => {
    const persistPath = join(tmp, "stale-pid.json")
    writeTunnels(persistPath, [provisionedFixture({ pid: 987654321 })])
    const rec: Rec = { starts: [], stops: 0 }
    const reg = makeRegistry(rec, { isProcessAlive: () => false }, persistPath)
    await reg.restoreOnBoot()

    expect(rec.starts).toHaveLength(1)
    expect(reg.get("tun_legacy")).toMatchObject({ status: "active", pid: 987_654_242 })
  })

  it("reaps an alive orphan for a private tunnel and spawns behind a fresh guard", async () => {
    const persistPath = join(tmp, "private-orphan.json")
    writeTunnels(persistPath, [
      provisionedFixture({ access: "private", pid: 987654321 }),
    ])
    const rec: Rec = { starts: [], stops: 0 }
    const kills: Array<{ pid: number; signal?: string }> = []
    const reg = makeRegistry(
      rec,
      {
        isProcessAlive: () => true,
        isConnectorProcess: () => true,
        killProcess: (pid, signal) => void kills.push({ pid, signal }),
      },
      persistPath,
    )
    await reg.restoreOnBoot()

    expect(kills).toEqual([{ pid: 987654321, signal: "SIGTERM" }])
    expect(rec.starts).toHaveLength(1)
    expect(reg.get("tun_legacy")).toMatchObject({
      status: "active",
      access: "private",
      pid: 987_654_242,
    })
    expect(reg.get("tun_legacy")?.url).toMatch(/^https:\/\/legacy\.example\.test\/\?t=/)
  })

  it("ensureKeyed adopts a still-alive orphan for a keyed tunnel too (no duplicate spawn)", async () => {
    const persistPath = join(tmp, "adopt-keyed.json")
    writeTunnels(persistPath, [
      provisionedFixture({
        id: "tun_keyed",
        name: undefined,
        key: "app.demo.svc.12345678",
        owner: { appId: "@demo/app", service: "svc" },
        pid: 987654321,
      }),
    ])
    const rec: Rec = { starts: [], stops: 0 }
    const kills: number[] = []
    const reg = makeRegistry(
      rec,
      {
        isProcessAlive: pid => pid === 987654321,
        isConnectorProcess: pid => pid === 987654321,
        killProcess: pid => void kills.push(pid),
      },
      persistPath,
    )

    const desc = await reg.ensureKeyed({
      key: "app.demo.svc.12345678",
      provider: "cloudflare-provisioned",
      targetPort: 4000,
      public: true,
    })
    expect(rec.starts).toHaveLength(0)
    expect(kills).toEqual([])
    expect(desc).toMatchObject({
      id: "tun_keyed",
      status: "active",
      pid: 987654321,
      publicUrl: "https://legacy.example.test",
    })
    expect(reg.list()).toHaveLength(1)
  })

  it("refuses to adopt when the gateway exposure guard trips, reaps the orphan and errors", async () => {
    const persistPath = join(tmp, "guard.json")
    writeTunnels(persistPath, [provisionedFixture({ pid: 987654321 })])
    const rec: Rec = { starts: [], stops: 0 }
    const kills: number[] = []
    const reg = makeRegistry(
      rec,
      {
        isProcessAlive: pid => pid === 987654321,
        isConnectorProcess: pid => pid === 987654321,
        killProcess: pid => void kills.push(pid),
        gatewayGuard: { port: 4000, isProtected: () => false },
      },
      persistPath,
    )
    await reg.restoreOnBoot()

    expect(kills).toEqual([987654321])
    expect(rec.starts).toHaveLength(0)
    expect(reg.get("tun_legacy")?.status).toBe("error")
    expect(reg.get("tun_legacy")?.lastError).toMatch(/refusing a public tunnel/)
  })

  it("adopts behind the exposure guard when the daemon port is protected", async () => {
    const persistPath = join(tmp, "guard-ok.json")
    writeTunnels(persistPath, [provisionedFixture({ pid: 987654321 })])
    const rec: Rec = { starts: [], stops: 0 }
    const kills: number[] = []
    const reg = makeRegistry(
      rec,
      {
        isProcessAlive: pid => pid === 987654321,
        isConnectorProcess: pid => pid === 987654321,
        killProcess: pid => void kills.push(pid),
        gatewayGuard: { port: 4000, isProtected: () => true },
      },
      persistPath,
    )
    await reg.restoreOnBoot()

    expect(kills).toEqual([])
    expect(rec.starts).toHaveLength(0)
    expect(reg.get("tun_legacy")?.status).toBe("active")
  })

  it("never adopts or signals a live pid that is not the connector binary", async () => {
    const persistPath = join(tmp, "pid-reuse.json")
    writeTunnels(persistPath, [provisionedFixture({ pid: 987654321 })])
    const rec: Rec = { starts: [], stops: 0 }
    const kills: number[] = []
    const reg = makeRegistry(
      rec,
      {
        isProcessAlive: () => true,
        isConnectorProcess: () => false,
        killProcess: pid => void kills.push(pid),
      },
      persistPath,
    )
    await reg.restoreOnBoot()

    expect(kills).toEqual([])
    expect(rec.starts).toHaveLength(1)
    expect(reg.get("tun_legacy")).toMatchObject({ status: "active", pid: 987_654_242 })
  })

  it("reaps an orphan at boot when autostart was explicitly disabled", async () => {
    const persistPath = join(tmp, "optout-orphan.json")
    writeTunnels(persistPath, [
      provisionedFixture({ autostart: false, pid: 987654321 }),
    ])
    const rec: Rec = { starts: [], stops: 0 }
    const kills: number[] = []
    const reg = makeRegistry(
      rec,
      {
        isProcessAlive: () => true,
        isConnectorProcess: () => true,
        killProcess: (pid, signal) => void kills.push({ pid, signal } as never),
      },
      persistPath,
    )
    await reg.restoreOnBoot()

    expect(rec.starts).toHaveLength(0)
    expect(kills).toEqual([{ pid: 987654321, signal: "SIGTERM" }])
    expect(reg.get("tun_legacy")?.status).toBe("stopped")
  })

  it("reaps an unclaimed keyed orphan on shutdown instead of leaking it", async () => {
    const persistPath = join(tmp, "keyed-orphan.json")
    writeTunnels(persistPath, [
      provisionedFixture({
        id: "tun_keyed",
        name: undefined,
        key: "app.demo.svc.12345678",
        owner: { appId: "@demo/app", service: "svc" },
        pid: 987654321,
      }),
    ])
    const rec: Rec = { starts: [], stops: 0 }
    const kills: number[] = []
    const reg = makeRegistry(
      rec,
      {
        isProcessAlive: () => true,
        isConnectorProcess: () => true,
        killProcess: (pid, signal) => void kills.push({ pid, signal } as never),
      },
      persistPath,
    )
    await reg.restoreOnBoot()
    expect(kills).toEqual([])
    await reg.shutdown()

    expect(kills).toEqual([{ pid: 987654321, signal: "SIGTERM" }])
  })
})

describe("connector process identity", () => {
  it("matches only the executable token or adapter package path, never a substring", () => {
    expect(commandLineMatchesProvider(["/usr/local/bin/ngrok", "http", "7000"], "ngrok")).toBe(true)
    expect(commandLineMatchesProvider(["/opt/bin/cloudflared", "tunnel", "run"], "ngrok")).toBe(false)
    expect(
      commandLineMatchesProvider(["cloudflared", "--config", "x.yml", "tunnel"], "cloudflare-provisioned"),
    ).toBe(true)
    expect(
      commandLineMatchesProvider(["node", "/usr/lib/agentproto-adapter-relay/bin.js"], "@scope/agentproto-adapter-relay"),
    ).toBe(true)
    // Negative cases: token in an argument or filename must not pass.
    expect(
      commandLineMatchesProvider(["vim", "/home/u/cloudflared.yml"], "cloudflare-provisioned"),
    ).toBe(false)
    expect(
      commandLineMatchesProvider(["vim", "/home/u/cloudflared.log"], "cloudflare-provisioned"),
    ).toBe(false)
    expect(
      commandLineMatchesProvider(["node", "/tmp/relay-notes.js"], "@scope/agentproto-adapter-relay"),
    ).toBe(false)
    expect(commandLineMatchesProvider(["curl", "https://ngrok.example.test"], "ngrok")).toBe(false)
  })

  it("does not adopt or signal a live orphan on the program name alone when no identity was recorded", async () => {
    const persistPath = join(tmp, "ngrok-orphan.json")
    writeTunnels(persistPath, [
      provisionedFixture({
        id: "tun_ngrok",
        name: "ngrok-test",
        provider: "ngrok",
        autostart: true,
        hostname: "demo.ngrok-free.app",
        publicUrl: "https://demo.ngrok-free.app",
        hostnames: undefined,
        tunnelId: undefined,
        pid: 987654321,
      }),
    ])
    const rec: Rec = { starts: [], stops: 0 }
    const kills: number[] = []
    const logged: string[] = []
    const reg = makeRegistry(
      rec,
      {
        isProcessAlive: pid => pid === 987654321,
        readProcessInfo: pid =>
          pid === 987654321
            ? { argv: ["/usr/local/bin/ngrok", "http", "4000"], started: "12345" }
            : null,
        killProcess: pid => void kills.push(pid),
        onLog: line => logged.push(line),
      },
      persistPath,
    )
    await reg.restoreOnBoot()

    expect(rec.starts).toHaveLength(1)
    expect(kills).toEqual([])
    expect(reg.get("tun_ngrok")).toMatchObject({
      status: "active",
      provider: "ngrok",
      pid: 987_654_242,
      publicUrl: "https://demo.ngrok-free.app",
    })
    expect(reg.get("tun_ngrok")?.pidIdentity).toBeUndefined()
    const warning = logged.find(line => line.includes("no recorded process identity"))
    expect(warning).toContain("tun_ngrok")
    expect(warning).toContain("987654321")
    expect(warning).not.toContain("/usr/local/bin/ngrok")
    expect(warning).not.toContain("http 4000")
    expect(warning).not.toContain("demo.ngrok-free.app")
  })

  it("does not adopt or signal a legacy pid whose process only mentions the binary in an argument", async () => {
    const persistPath = join(tmp, "substring-pid.json")
    writeTunnels(persistPath, [provisionedFixture({ pid: 987654321 })])
    const rec: Rec = { starts: [], stops: 0 }
    const kills: number[] = []
    const reg = makeRegistry(
      rec,
      {
        isProcessAlive: () => true,
        readProcessInfo: () => ({ argv: ["vim", "/home/u/cloudflared.yml"], started: "1" }),
        killProcess: pid => void kills.push(pid),
      },
      persistPath,
    )
    await reg.restoreOnBoot()

    expect(kills).toEqual([])
    expect(rec.starts).toHaveLength(1)
    expect(reg.get("tun_legacy")).toMatchObject({ status: "active", pid: 987_654_242 })
  })

  it("fails closed when OS process info is unavailable", async () => {
    const readInfo = () => null
    expect(fingerprintProcess(1234, readInfo)).toBeNull()
    expect(processMatchesProvider(1234, "cloudflare-provisioned", readInfo)).toBe(false)

    const persistPath = join(tmp, "no-info.json")
    writeTunnels(persistPath, [provisionedFixture({ pid: 987654321 })])
    const rec: Rec = { starts: [], stops: 0 }
    const kills: number[] = []
    const reg = makeRegistry(
      rec,
      {
        isProcessAlive: () => true,
        readProcessInfo: readInfo,
        killProcess: pid => void kills.push(pid),
      },
      persistPath,
    )
    await reg.restoreOnBoot()
    expect(kills).toEqual([])
    expect(rec.starts).toHaveLength(1)
  })

  it("requires the persisted fingerprint to match before adopting a pid", async () => {
    const persistPath = join(tmp, "fingerprint.json")
    writeTunnels(persistPath, [
      provisionedFixture({ pid: 987654321, pidIdentity: "fp-original" }),
    ])
    const rec: Rec = { starts: [], stops: 0 }
    const kills: number[] = []
    const reg = makeRegistry(
      rec,
      {
        isProcessAlive: () => true,
        readProcessFingerprint: () => "fp-reused",
        killProcess: pid => void kills.push(pid),
      },
      persistPath,
    )
    await reg.restoreOnBoot()

    // A different process now owns the pid: neither adopt nor kill it.
    expect(kills).toEqual([])
    expect(rec.starts).toHaveLength(1)
    expect(reg.get("tun_legacy")).toMatchObject({ status: "active", pid: 987_654_242 })
  })

  it("adopts when the persisted fingerprint matches and pins it to the live pid", async () => {
    const persistPath = join(tmp, "fingerprint-ok.json")
    writeTunnels(persistPath, [
      provisionedFixture({ pid: 987654321, pidIdentity: "fp-original" }),
    ])
    const rec: Rec = { starts: [], stops: 0 }
    const reg = makeRegistry(
      rec,
      {
        isProcessAlive: () => true,
        readProcessFingerprint: () => "fp-original",
        killProcess: () => {},
      },
      persistPath,
    )
    await reg.restoreOnBoot()

    expect(rec.starts).toHaveLength(0)
    expect(reg.get("tun_legacy")).toMatchObject({
      status: "active",
      pid: 987654321,
      pidIdentity: "fp-original",
    })
  })

  it("re-verifies identity before an adopted provider stop signals the pid", async () => {
    const persistPath = join(tmp, "adopted-stop.json")
    writeTunnels(persistPath, [
      provisionedFixture({ pid: 987654321, pidIdentity: "fp-original" }),
    ])
    const rec: Rec = { starts: [], stops: 0 }
    const kills: number[] = []
    let live = true
    let fingerprint = "fp-original"
    const reg = makeRegistry(
      rec,
      {
        isProcessAlive: () => live,
        readProcessFingerprint: () => fingerprint,
        killProcess: (pid, signal) => void kills.push(pid, signal as never),
      },
      persistPath,
    )
    await reg.restoreOnBoot()
    expect(reg.get("tun_legacy")?.status).toBe("active")
    expect(kills).toEqual([])

    // The connector died and the OS reused its pid for another process.
    fingerprint = "fp-reused"
    await reg.stop("tun_legacy")
    expect(kills).toEqual([])
    expect(reg.get("tun_legacy")?.status).toBe("stopped")

    // Same check applies when shutdown stops an adopted connector.
    writeTunnels(persistPath, [
      provisionedFixture({ id: "tun_shutdown", pid: 987654321, pidIdentity: "fp-original" }),
    ])
    fingerprint = "fp-original"
    live = true
    const reg2 = makeRegistry(
      rec,
      {
        isProcessAlive: () => live,
        readProcessFingerprint: () => fingerprint,
        killProcess: (pid, signal) => void kills.push(pid, signal as never),
      },
      persistPath,
    )
    await reg2.restoreOnBoot()
    live = false
    await reg2.shutdown()
    expect(kills).toEqual([])
  })
})

describe("TunnelRegistry.start(idOrName)", () => {
  it("restarts an existing stopped tunnel in place with the same id, URL and provider key", async () => {
    const rec: Rec = { starts: [], stops: 0 }
    const reg = makeRegistry(rec)
    const created = await reg.create({
      provider: "cloudflare-provisioned",
      targetPort: 4000,
      name: "relay",
      hostname: "relay.example.test",
      public: true,
    })
    await reg.stop(created.id)
    expect(reg.get(created.id)?.status).toBe("stopped")

    const restarted = await reg.start(created.id)
    expect(restarted).toMatchObject({
      id: created.id,
      status: "active",
      publicUrl: created.publicUrl,
      hostname: "relay.example.test",
      tunnelId: "remote-1",
    })
    expect(reg.list()).toHaveLength(1)
    expect(rec.starts).toHaveLength(2)
    expect(rec.starts[0]!.tunnel?.key).toBe(rec.starts[1]!.tunnel?.key)
    expect(rec.starts[1]!.tunnel?.hostnames).toEqual(["relay.example.test"])
  })

  it("also accepts the friendly name, including for an errored tunnel", async () => {
    const rec: Rec = { starts: [], stops: 0, fail: "temporary failure" }
    const reg = makeRegistry(rec)
    const created = await reg.create({
      provider: "cloudflare-provisioned",
      targetPort: 4000,
      name: "relay",
      public: true,
    }).catch(() => undefined)
    // create failed but left its errored descriptor behind
    const errored = reg.list().find(t => t.name === "relay")
    expect(created).toBeUndefined()
    expect(errored?.status).toBe("error")

    rec.fail = undefined
    const restarted = await reg.start("relay")
    expect(restarted.id).toBe(errored!.id)
    expect(restarted.status).toBe("active")
    expect(reg.list()).toHaveLength(1)
  })

  it("refuses an already active tunnel and an unknown id/name", async () => {
    const rec: Rec = { starts: [], stops: 0 }
    const reg = makeRegistry(rec)
    const created = await reg.create({
      provider: "cloudflare-provisioned",
      targetPort: 4000,
      name: "relay",
      public: true,
    })
    await expect(reg.start(created.id)).rejects.toThrow(/already active/)
    expect(rec.starts).toHaveLength(1)
    await expect(reg.start("nope")).rejects.toThrow(/no tunnel "nope"/)
  })

  it("redacts stored credential secrets from logs, health, lastError and rejection", async () => {
    const secret = "sk-super-secret-value"
    const logged: string[] = []
    const rec: Rec = {
      starts: [],
      stops: 0,
      log: `provider logged token=${secret}`,
      healthReason: `degraded because ${secret}`,
      fail: `provision failed with ${secret}`,
    }
    const reg = new (class extends TunnelRegistry {
      protected override async pickProviderForTest(): Promise<RemoteProvider> {
        return mockProvider(rec)
      }
    })({
      persistPath: join(tmp, "secrets.json"),
      workspace: tmp,
      onLog: line => logged.push(line),
      readCreds: async slug =>
        slug === "cloudflare-provisioned"
          ? { provisionerUrl: "https://api.example.test", apiKey: secret }
          : null,
    })
    live.push(reg)

    await expect(
      reg.create({
        provider: "cloudflare-provisioned",
        targetPort: 4000,
        name: "leaky",
        public: true,
      }),
    ).rejects.toThrow(/provision failed/)
    const desc = reg.list().find(t => t.name === "leaky")
    expect(desc?.status).toBe("error")
    expect(desc?.lastError).not.toContain(secret)
    expect(desc?.lastError).toContain("[redacted]")
    expect(logged.join("\n")).not.toContain(secret)
    expect(logged.join("\n")).toContain("[redacted]")
  })

  it("redacts secrets from the autostart failure log too", async () => {
    const secret = "sk-autostart-secret"
    const persistPath = join(tmp, "restore-secret.json")
    writeTunnels(persistPath, [
      provisionedFixture({ status: "stopped", pid: null, name: "autostart-leak" }),
    ])
    const logged: string[] = []
    const rec: Rec = { starts: [], stops: 0, log: `log ${secret}`, fail: `boom ${secret}` }
    const reg = new (class extends TunnelRegistry {
      protected override async pickProviderForTest(): Promise<RemoteProvider> {
        return mockProvider(rec)
      }
    })({
      persistPath,
      workspace: tmp,
      onLog: line => logged.push(line),
      readCreds: async () => ({ apiKey: secret }),
    })
    live.push(reg)
    await reg.restoreOnBoot()

    expect(rec.starts).toHaveLength(1)
    expect(reg.get("tun_legacy")).toMatchObject({ status: "error" })
    expect(reg.get("tun_legacy")?.lastError).not.toContain(secret)
    expect(logged.join("\n")).not.toContain(secret)
    expect(logged.join("\n")).toContain("[redacted]")
  })
})
