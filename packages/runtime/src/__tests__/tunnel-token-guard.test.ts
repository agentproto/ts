import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  assertTokenTunnelFixedTarget,
  assertTokenTunnelNeedsFixedBearer,
  mergeCredsForDescriptor,
} from "../tunnels/registry-support.js"
import { TunnelRegistry, type TunnelDescriptor } from "../tunnels/registry.js"
import type { RemoteProvider, ProviderStartOptions } from "../remote-providers/types.js"
import { outsideProof, runWithProof } from "../operator-proof/context.js"
import type { CallerProof } from "../operator-proof/caller.js"

const HOSTNAME = "daemon.example.test"
const PORT = 18790

const operator: CallerProof = { kind: "operator" }
const session: CallerProof = { kind: "session", sessionId: "sess_test" }
const anonymous: CallerProof = { kind: "anonymous" }
function as<T>(proof: CallerProof, fn: () => Promise<T>): Promise<T> {
  return runWithProof({ current: () => proof }, fn)
}

let home: string
let tokenFile: string
let prevHome: string | undefined

beforeEach(() => {
  prevHome = process.env.AGENTPROTO_HOME
  home = mkdtempSync(join(tmpdir(), "tunnel-token-guard-"))
  chmodSync(home, 0o700)
  tokenFile = join(home, "connector.token")
  writeFileSync(tokenFile, "connector-token-secret-0123456789abcdef\n", { mode: 0o600 })
  chmodSync(tokenFile, 0o600)
  process.env.AGENTPROTO_HOME = home
})
afterEach(() => {
  if (prevHome === undefined) delete process.env.AGENTPROTO_HOME
  else process.env.AGENTPROTO_HOME = prevHome
  rmSync(home, { recursive: true, force: true })
})

const readCreds = async (slug: string) =>
  slug === "cloudflare-token" ? { hostname: HOSTNAME, connectorTokenFile: tokenFile } : null

interface MockCalls {
  starts: number
  stops: number
  startOpts: ProviderStartOptions[]
  credsSeen: Array<Record<string, string>>
}

function mockRegistry(opts: {
  persistPath?: string
  fixed?: () => boolean
  readProcessFingerprint?: (pid: number) => string | null
  isProcessAlive?: (pid: number) => boolean
  killProcess?: (pid: number, signal?: NodeJS.Signals) => void
  onLog?: (line: string) => void
  creds?: (slug: string) => Promise<Record<string, string> | null>
  unanswered?: boolean
  failStart?: boolean
  failStop?: boolean
  onStop?: () => Promise<void>
  onStart?: () => Promise<void> | undefined
  transitionTimeoutMs?: number
  startTimeoutMs?: number
} = {}): { Reg: new () => TunnelRegistry; calls: MockCalls; nextPid: (pid: number) => void } {
  const calls: MockCalls = { starts: 0, stops: 0, startOpts: [], credsSeen: [] }
  let pid = 900001
  class Reg extends TunnelRegistry {
    constructor() {
      super({
        persistPath: opts.persistPath ?? join(home, "tunnels.json"),
        workspace: home,
        readCreds: async slug => (opts.creds ?? readCreds)(slug),
        gatewayGuard: {
          port: PORT,
          isProtected: () => true,
          fixedBearerActive: opts.fixed ?? (() => true),
        },
        ...(opts.isProcessAlive ? { isProcessAlive: opts.isProcessAlive } : {}),
        ...(opts.readProcessFingerprint ? { readProcessFingerprint: opts.readProcessFingerprint } : {}),
        ...(opts.killProcess ? { killProcess: opts.killProcess } : {}),
        ...(opts.onLog ? { onLog: opts.onLog } : {}),
        ...(opts.transitionTimeoutMs !== undefined
          ? { transitionTimeoutMs: opts.transitionTimeoutMs }
          : {}),
        ...(opts.startTimeoutMs !== undefined ? { startTimeoutMs: opts.startTimeoutMs } : {}),
      })
    }
    protected override async pickProviderForTest(
      _provider: string,
      desc: TunnelDescriptor,
    ): Promise<RemoteProvider> {
      calls.credsSeen.push(await this.credsForDescriptor(desc))
      const provider: RemoteProvider = {
        id: "mock",
        async start(startOpts) {
          calls.starts++
          calls.startOpts.push(startOpts)
          if (opts.failStart) throw new Error("boom")
          // Suspended provider.start (e.g. a slow preflight): the spawn and
          // its pid callback only happen once the gate releases.
          const gate = opts.onStart?.()
          if (gate) await gate
          startOpts.onSpawnPid?.(pid)
          return {
            publicUrl: `https://${HOSTNAME}`,
            pid,
            hostnames: [HOSTNAME],
            ...(opts.unanswered ? { unanswered: true } : {}),
          }
        },
        async stop() {
          calls.stops++
          if (opts.failStop) throw new Error("stop failed")
          await opts.onStop?.()
        },
      }
      return provider
    }
  }
  return { Reg, calls, nextPid: p => { pid = p } }
}

function persistedTunnel(over: Partial<TunnelDescriptor> = {}): TunnelDescriptor {
  return {
    id: "tun-token-1",
    provider: "cloudflare-token",
    targetHost: "127.0.0.1",
    targetPort: PORT,
    publicUrl: `https://${HOSTNAME}`,
    status: "active",
    pid: 900001,
    createdAt: new Date().toISOString(),
    hostname: HOSTNAME,
    access: "public",
    ...over,
  }
}

describe("cloudflare-token fixed-bearer guard", () => {
  it("refuses cloudflare-token unless the daemon's fixed bearer token is active", () => {
    const desc = { provider: "cloudflare-token" }
    expect(() => assertTokenTunnelNeedsFixedBearer(undefined, desc)).toThrow(/fixed bearer token active/)
    expect(() =>
      assertTokenTunnelNeedsFixedBearer({ port: PORT, isProtected: () => true, fixedBearerActive: () => false }, desc),
    ).toThrow(/fixed bearer token active/)
    expect(() =>
      assertTokenTunnelNeedsFixedBearer({ port: PORT, isProtected: () => true, fixedBearerActive: () => true }, desc),
    ).not.toThrow()
    // Other providers are governed by their own access guard.
    expect(() =>
      assertTokenTunnelNeedsFixedBearer(
        { port: PORT, isProtected: () => true, fixedBearerActive: () => false },
        { provider: "cloudflare-provisioned" },
      ),
    ).not.toThrow()
  })

  it("accepts only public access to the daemon's own loopback port", () => {
    const t = { provider: "cloudflare-token", targetHost: "127.0.0.1", targetPort: PORT }
    expect(() => assertTokenTunnelFixedTarget(undefined, { ...t, access: "public" })).toThrow(/only point at this daemon/)
    expect(() => assertTokenTunnelFixedTarget({ port: PORT }, { ...t, access: "private" })).toThrow(/public by nature/)
    expect(() =>
      assertTokenTunnelFixedTarget({ port: PORT }, { ...t, access: "public", targetPort: 3999 }),
    ).toThrow(/own loopback port/)
    expect(() =>
      assertTokenTunnelFixedTarget({ port: PORT }, { ...t, access: "public", targetHost: "10.0.0.5" }),
    ).toThrow(/own loopback port/)
    expect(() => assertTokenTunnelFixedTarget({ port: PORT }, { ...t, access: "public" })).not.toThrow()
    expect(() =>
      assertTokenTunnelFixedTarget({ port: PORT }, { ...t, access: "private", targetPort: 3999, provider: "cloudflare-managed" }),
    ).not.toThrow()
  })
})

describe("cloudflare-token in TunnelRegistry", () => {
  it("B2: compares the requested hostname with the stored one in the registry and never lets a descriptor override it", async () => {
    // mergeCredsForDescriptor keeps the stored hostname for this slug.
    const merged = await mergeCredsForDescriptor(persistedTunnel({ hostname: "attacker.example.org" }), readCreds)
    expect(merged.hostname).toBe(HOSTNAME)

    const { Reg, calls } = mockRegistry()
    const registry = new Reg()
    try {
      for (const bad of ["attacker.example.org", "   ", "127.0.0.1"]) {
        await expect(
          as(operator, () =>
            registry.create({ provider: "cloudflare-token", targetPort: PORT, hostname: bad, public: true }),
          ),
        ).rejects.toThrow(/does not match the hostname configured|valid public DNS name/)
      }
      expect(calls.starts).toBe(0)
      expect(registry.list()).toEqual([])

      const desc = await as(operator, () =>
        registry.create({ provider: "cloudflare-token", targetPort: PORT, hostname: HOSTNAME.toUpperCase(), public: true }),
      )
      expect(calls.starts).toBe(1)
      expect(desc.hostname).toBe(HOSTNAME)
      expect(desc.publicUrl).toBe(`https://${HOSTNAME}`)
      expect(calls.credsSeen.at(-1)?.hostname).toBe(HOSTNAME)
    } finally {
      await registry.shutdown()
    }
  })

  it("B3: requires public: true, only the daemon's port, no guard link and revoke refuses", async () => {
    const { Reg, calls } = mockRegistry()
    const registry = new Reg()
    try {
      await expect(
        as(operator, () =>
          registry.create({ provider: "cloudflare-token", targetPort: PORT, hostname: HOSTNAME }),
        ),
      ).rejects.toThrow(/public by nature/)
      await expect(
        as(operator, () =>
          registry.create({ provider: "cloudflare-token", targetPort: 3999, hostname: HOSTNAME, public: true }),
        ),
      ).rejects.toThrow(/own loopback port/)
      await expect(
        as(operator, () =>
          registry.create({
            provider: "cloudflare-token",
            targetPort: PORT,
            targetHost: "10.0.0.5",
            hostname: HOSTNAME,
            public: true,
          }),
        ),
      ).rejects.toThrow(/own loopback port/)
      expect(calls.starts).toBe(0)

      const desc = await as(operator, () =>
        registry.create({ provider: "cloudflare-token", targetPort: PORT, hostname: HOSTNAME, public: true }),
      )
      expect(desc.access).toBe("public")
      expect(desc.expiresAt).toBeUndefined()
      expect(desc.ttl).toBeUndefined()
      expect(desc.url).toBe(`https://${HOSTNAME}`)
      expect(desc.url).not.toContain("t=")
      expect(() => registry.revoke(desc.id)).toThrow(/no local access guard to revoke/)
    } finally {
      await registry.shutdown()
    }
  })

  it("refuses a restored cloudflare-token descriptor that claims private access", async () => {
    const persistPath = join(home, "tunnels.json")
    writeFileSync(
      persistPath,
      JSON.stringify({
        savedAt: new Date().toISOString(),
        tunnels: [persistedTunnel({ status: "stopped", pid: null, access: "private", autostart: true })],
      }),
    )
    const { Reg, calls } = mockRegistry({ persistPath })
    const registry = new Reg()
    try {
      await registry.restoreOnBoot()
      expect(calls.starts).toBe(0)
      expect(registry.get("tun-token-1")?.status).toBe("error")
      expect(registry.get("tun-token-1")?.lastError).toMatch(/public by nature/)
    } finally {
      await registry.shutdown()
    }
  })

  it("S3: create/start/ensureKeyed require the operator proof; boot restore works without it", async () => {
    const persistPath = join(home, "tunnels.json")
    const { Reg, calls } = mockRegistry({ persistPath })
    const registry = new Reg()
    try {
      for (const proof of [session, anonymous]) {
        await expect(
          as(proof, () =>
            registry.create({ provider: "cloudflare-token", targetPort: PORT, hostname: HOSTNAME, public: true }),
          ),
        ).rejects.toThrow(/operator_proof_required/)
      }
      expect(calls.starts).toBe(0)

      const desc = await as(operator, () =>
        registry.create({ provider: "cloudflare-token", targetPort: PORT, hostname: HOSTNAME, public: true }),
      )
      expect(calls.starts).toBe(1)
      await registry.stop(desc.id)
      await expect(as(session, () => registry.start(desc.id))).rejects.toThrow(/operator_proof_required/)
      await expect(as(session, () =>
        registry.ensureKeyed({
          key: "token-key",
          provider: "cloudflare-token",
          targetPort: PORT,
          hostname: HOSTNAME,
          public: true,
        }),
      )).rejects.toThrow(/operator_proof_required/)
      expect(calls.starts).toBe(1)

      // After delete, a session cannot reopen it.
      await as(operator, () => registry.delete(desc.id))
      await expect(
        as(session, () =>
          registry.create({ provider: "cloudflare-token", targetPort: PORT, hostname: HOSTNAME, public: true }),
        ),
      ).rejects.toThrow(/operator_proof_required/)

      // A fresh descriptor, stopped gracefully, comes back on boot with no proof at all.
      const desc2 = await as(operator, () =>
        registry.create({ provider: "cloudflare-token", targetPort: PORT, hostname: HOSTNAME, public: true }),
      )
      expect(calls.starts).toBe(2)
      await registry.shutdown()
      const restored = new Reg()
      try {
        await outsideProof(() => restored.restoreOnBoot())
        expect(calls.starts).toBe(3)
        expect(restored.get(desc2.id)?.status).toBe("active")
      } finally {
        await restored.shutdown()
      }
    } finally {
      await registry.shutdown()
    }
  })

  it("B1: records the pid and identity of every spawn at once, so a restart without bearer stops the live connector", async () => {
    const persistPath = join(home, "tunnels.json")
    const alive = new Set<number>([900001])
    const killed: Array<[number, NodeJS.Signals | undefined]> = []
    const fingerprints: Record<number, string> = { 900001: "fp-900001", 900002: "fp-900002" }
    const { Reg, calls, nextPid } = mockRegistry({
      persistPath,
      fixed: () => true,
      isProcessAlive: pid => alive.has(pid),
      readProcessFingerprint: pid => fingerprints[pid] ?? null,
      killProcess: (pid, signal) => {
        killed.push([pid, signal])
        alive.delete(pid)
      },
    })
    const registry = new Reg()
    let liveDesc: TunnelDescriptor | undefined
    const desc = await as(operator, () =>
      registry.create({ provider: "cloudflare-token", targetPort: PORT, hostname: HOSTNAME, public: true }),
    )
    expect(desc.pid).toBe(900001)
    expect(desc.pidIdentity).toBe("fp-900001")

    // The supervisor crashes and respawns cloudflared under a new pid.
    nextPid(900002)
    alive.add(900002)
    calls.startOpts[0]!.onSpawnPid!(900002)
    const after = registry.get(desc.id)!
    expect(after.pid).toBe(900002)
    expect(after.pidIdentity).toBe("fp-900002")
    // Saved at once, without waiting for the persist debounce.
    const onDisk = JSON.parse(readFileSync(persistPath, "utf8")).tunnels as TunnelDescriptor[]
    liveDesc = onDisk.find(t => t.id === desc.id)
    expect(liveDesc).toMatchObject({ pid: 900002, pidIdentity: "fp-900002" })
    // Stop the test registry's timers, then restore the live on-disk snapshot
    // exactly as an abruptly killed daemon would have left it.
    await registry.shutdown()
    writeFileSync(persistPath, JSON.stringify({ savedAt: new Date().toISOString(), tunnels: [liveDesc] }))

    // Daemon restarted WITHOUT its fixed bearer: the live pid 900002 must be signalled.
    const killed2: Array<[number, NodeJS.Signals | undefined]> = []
    const alive2 = new Set<number>([900002])
    const { Reg: Reg2, calls: calls2 } = mockRegistry({
      persistPath,
      fixed: () => false,
      isProcessAlive: pid => alive2.has(pid),
      readProcessFingerprint: pid => fingerprints[pid] ?? null,
      killProcess: (pid, signal) => {
        killed2.push([pid, signal])
        alive2.delete(pid)
      },
    })
    const registry2 = new Reg2()
    await registry2.restoreOnBoot()
    expect(killed2).toContainEqual([900002, "SIGTERM"])
    expect(killed2.some(([pid]) => pid === 900001)).toBe(false)
    expect(calls2.starts).toBe(0)
    const errored = registry2.list().find(t => t.provider === "cloudflare-token")!
    expect(errored.status).toBe("error")
    expect(errored.lastError).toMatch(/refusing a cloudflare-token tunnel/)
  })

  it("B1: an unidentified live connector from a previous run is reported loudly as possibly still up", async () => {
    const persistPath = join(home, "tunnels.json")
    writeFileSync(
      persistPath,
      JSON.stringify({
        savedAt: new Date().toISOString(),
        tunnels: [persistedTunnel({ id: "tun-unid", pid: 900001 })],
      }),
    )
    const logs: string[] = []
    const killed: Array<[number, NodeJS.Signals | undefined]> = []
    const { Reg } = mockRegistry({
      persistPath,
      fixed: () => false,
      isProcessAlive: pid => pid === 900001,
      readProcessFingerprint: () => null,
      killProcess: (pid, signal) => killed.push([pid, signal]),
      onLog: line => logs.push(line),
    })
    const registry = new Reg()
    await registry.restoreOnBoot()
    expect(killed).toEqual([])
    expect(logs.some(line => line.includes("900001") && /may still be up/i.test(line))).toBe(true)
    const desc = registry.get("tun-unid")!
    expect(desc.status).toBe("error")
    expect(desc.lastError).toMatch(/may still be up/i)
    expect(desc.lastError).toContain("900001")
  })

  it("S2: adopting a surviving connector re-checks the token file (widened or deleted refuses and stops it)", async () => {
    for (const breakFile of ["widened", "deleted"] as const) {
      const persistPath = join(home, `tunnels-${breakFile}.json`)
      writeFileSync(
        persistPath,
        JSON.stringify({
          savedAt: new Date().toISOString(),
          tunnels: [persistedTunnel({ pid: 900001, pidIdentity: "fp-900001" })],
        }),
      )
      if (breakFile === "widened") {
        writeFileSync(tokenFile, "connector-token-secret-0123456789abcdef\n", { mode: 0o600 })
        chmodSync(tokenFile, 0o644)
      } else {
        rmSync(tokenFile, { force: true })
      }
      const alive = new Set<number>([900001])
      const killed: Array<[number, NodeJS.Signals | undefined]> = []
      const { Reg, calls, nextPid } = mockRegistry({
        persistPath,
        fixed: () => true,
        isProcessAlive: pid => alive.has(pid),
        readProcessFingerprint: pid => (pid === 900001 ? "fp-900001" : null),
        killProcess: (pid, signal) => {
          killed.push([pid, signal])
          alive.delete(pid)
        },
      })
      nextPid(900002)
      const registry = new Reg()
      await registry.restoreOnBoot()
      expect(killed, breakFile).toContainEqual([900001, "SIGTERM"])
      expect(calls.starts, breakFile).toBe(1)
      const desc = registry.get("tun-token-1")!
      expect(desc.pid, breakFile).toBe(900002)
      expect(desc.status, breakFile).toBe("active")
      await registry.shutdown()
      // restore the token file for the next iteration
      writeFileSync(tokenFile, "connector-token-secret-0123456789abcdef\n", { mode: 0o600 })
      chmodSync(tokenFile, 0o600)
    }
  })

  it("1: stop and delete of a cloudflare-token tunnel are persisted immediately (no debounce)", async () => {
    const persistPath = join(home, "tunnels.json")
    const { Reg } = mockRegistry({ persistPath })
    const registry = new Reg()
    try {
      const desc = await as(operator, () =>
        registry.create({ provider: "cloudflare-token", targetPort: PORT, hostname: HOSTNAME, public: true }),
      )
      const disk = () => JSON.parse(readFileSync(persistPath, "utf8")).tunnels as TunnelDescriptor[]
      expect(disk().find(t => t.id === desc.id)).toMatchObject({ pid: 900001 })

      await registry.stop(desc.id)
      // Read the file at once, before the 1.5 s persist debounce could fire.
      expect(disk().find(t => t.id === desc.id)).toMatchObject({
        status: "stopped",
        stoppedByOwner: true,
        pid: null,
      })

      await as(operator, () => registry.start(desc.id))
      await as(operator, () => registry.delete(desc.id))
      expect(disk().find(t => t.id === desc.id)).toBeUndefined()
    } finally {
      await registry.shutdown()
    }
  })

  it("2: a cloudflare-token tunnel stopped by the owner stays stopped at the next boot until started", async () => {
    const persistPath = join(home, "tunnels.json")
    const first = mockRegistry({ persistPath })
    const registry = new first.Reg()
    const desc = await as(operator, () =>
      registry.create({ provider: "cloudflare-token", targetPort: PORT, hostname: HOSTNAME, public: true }),
    )
    await registry.stop(desc.id)
    expect(registry.get(desc.id)).toMatchObject({ status: "stopped", stoppedByOwner: true })
    await registry.shutdown()

    const second = mockRegistry({ persistPath })
    const restored = new second.Reg()
    try {
      await outsideProof(() => restored.restoreOnBoot())
      expect(second.calls.starts).toBe(0)
      expect(restored.get(desc.id)).toMatchObject({ status: "stopped", stoppedByOwner: true })

      const started = await as(operator, () => restored.start(desc.id))
      expect(second.calls.starts).toBe(1)
      expect(started).toMatchObject({ status: "active" })
      expect(started.stoppedByOwner).toBeUndefined()
    } finally {
      await restored.shutdown()
    }

    // Once restarted by the owner, a normal daemon shutdown lets it come back.
    const third = mockRegistry({ persistPath })
    const again = new third.Reg()
    try {
      await outsideProof(() => again.restoreOnBoot())
      expect(third.calls.starts).toBe(1)
      expect(again.get(desc.id)?.status).toBe("active")
    } finally {
      await again.shutdown()
    }
  })

  it("4: a tunnel whose health turns error is no longer reported active", async () => {
    const { Reg, calls } = mockRegistry()
    const registry = new Reg()
    try {
      const desc = await as(operator, () =>
        registry.create({ provider: "cloudflare-token", targetPort: PORT, hostname: HOSTNAME, public: true }),
      )
      expect(registry.get(desc.id)?.status).toBe("active")
      calls.startOpts[0]!.onHealth!({
        state: "error",
        reason: "cloudflared crash loop",
        checkedAt: new Date().toISOString(),
      })
      const after = registry.get(desc.id)!
      expect(after.status).toBe("error")
      expect(after.health?.state).toBe("error")
      expect(after.lastError).toBe("cloudflared crash loop")
    } finally {
      await registry.shutdown()
    }
  })

  it("1: non-token health errors keep the old behaviour and unanswered still settles", async () => {
    const { Reg, calls } = mockRegistry({ unanswered: true })
    const registry = new Reg()
    try {
      const desc = await as(operator, () =>
        registry.create({ provider: "cloudflare-provisioned", targetPort: 4000, public: true }),
      )
      expect(desc.status).toBe("starting")
      expect(registry.get(desc.id)).toMatchObject({ pid: 900001 })
      expect(registry.get(desc.id)?.url).toBeTruthy()
      calls.startOpts[0]!.onHealth!({
        state: "error",
        reason: "never answered",
        checkedAt: new Date().toISOString(),
      })
      const after = registry.get(desc.id)!
      expect(after.status).toBe("error")
      expect(after.pid).toBeNull()
      expect(after.pidIdentity).toBeUndefined()
      expect(after.url).toBeUndefined()
      expect(after.lastError).toContain("never answered")
    } finally {
      await registry.shutdown()
    }

    const active = mockRegistry()
    const reg2 = new active.Reg()
    try {
      const desc = await as(operator, () =>
        reg2.create({ provider: "cloudflare-provisioned", targetPort: 4000, public: true }),
      )
      active.calls.startOpts[0]!.onHealth!({
        state: "error",
        reason: "probe failed",
        checkedAt: new Date().toISOString(),
      })
      expect(reg2.get(desc.id)?.status).toBe("active")
    } finally {
      await reg2.shutdown()
    }
  })

  it("2: stop records the owner stop before awaiting provider.stop", async () => {
    let release!: () => void
    const gate = new Promise<void>(resolve => {
      release = resolve
    })
    const { Reg, calls } = mockRegistry({ onStop: () => gate })
    const registry = new Reg()
    try {
      const desc = await as(operator, () =>
        registry.create({ provider: "cloudflare-token", targetPort: PORT, hostname: HOSTNAME, public: true }),
      )
      const stopping = registry.stop(desc.id)
      // Let the queued transition reach provider.stop and block on the gate.
      await new Promise(r => setTimeout(r, 0))
      expect(calls.stops).toBe(1)
      const disk = JSON.parse(readFileSync(join(home, "tunnels.json"), "utf8")).tunnels as TunnelDescriptor[]
      expect(disk.find(t => t.id === desc.id)?.stoppedByOwner).toBe(true)
      release()
      await stopping
      expect(registry.get(desc.id)).toMatchObject({ status: "stopped", stoppedByOwner: true })
    } finally {
      release()
      await registry.shutdown()
    }
  })

  it("3: stopping an already stopped entry still records the owner stop for the next boot", async () => {
    const persistPath = join(home, "tunnels.json")
    writeFileSync(
      persistPath,
      JSON.stringify({
        savedAt: new Date().toISOString(),
        tunnels: [persistedTunnel({ id: "tun-stop", status: "stopped", pid: null, autostart: true })],
      }),
    )
    const first = mockRegistry({ persistPath })
    const registry = new first.Reg()
    await as(operator, () => registry.stop("tun-stop"))
    expect(registry.get("tun-stop")).toMatchObject({ status: "stopped", stoppedByOwner: true })
    const disk = JSON.parse(readFileSync(persistPath, "utf8")).tunnels as TunnelDescriptor[]
    expect(disk.find(t => t.id === "tun-stop")?.stoppedByOwner).toBe(true)
    await registry.shutdown()

    const second = mockRegistry({ persistPath })
    const restored = new second.Reg()
    try {
      await outsideProof(() => restored.restoreOnBoot())
      expect(second.calls.starts).toBe(0)
      expect(restored.get("tun-stop")?.status).toBe("stopped")
    } finally {
      await restored.shutdown()
    }
  })

  it("4: start clears and persists the owner stop after the proof check, even if the start fails", async () => {
    const persistPath = join(home, "tunnels.json")
    const first = mockRegistry({ persistPath })
    const registry = new first.Reg()
    const desc = await as(operator, () =>
      registry.create({ provider: "cloudflare-token", targetPort: PORT, hostname: HOSTNAME, public: true }),
    )
    await registry.stop(desc.id)
    await registry.shutdown()
    const onDisk = () => JSON.parse(readFileSync(persistPath, "utf8")).tunnels as TunnelDescriptor[]
    expect(onDisk().find(t => t.id === desc.id)?.stoppedByOwner).toBe(true)

    const second = mockRegistry({ persistPath, failStart: true })
    const reg2 = new second.Reg()
    try {
      await expect(as(session, () => reg2.start(desc.id))).rejects.toThrow(/operator_proof_required/)
      expect(onDisk().find(t => t.id === desc.id)?.stoppedByOwner).toBe(true)

      await expect(as(operator, () => reg2.start(desc.id))).rejects.toThrow(/boom/)
      expect(onDisk().find(t => t.id === desc.id)?.stoppedByOwner).toBeUndefined()
    } finally {
      await reg2.shutdown()
    }
  })

  it("5: a cloudflare-token tunnel recovers to active when health reports active after an error", async () => {
    const { Reg, calls } = mockRegistry()
    const registry = new Reg()
    try {
      const desc = await as(operator, () =>
        registry.create({ provider: "cloudflare-token", targetPort: PORT, hostname: HOSTNAME, public: true }),
      )
      const onHealth = calls.startOpts[0]!.onHealth!
      onHealth({ state: "error", reason: "crash loop", checkedAt: "t1" })
      expect(registry.get(desc.id)).toMatchObject({
        status: "error",
        health: { state: "error" },
        lastError: "crash loop",
      })
      onHealth({ state: "active", checkedAt: "t2" })
      const after = registry.get(desc.id)!
      expect(after.status).toBe("active")
      expect(after.health?.state).toBe("active")
      expect(after.lastError).toBeUndefined()
    } finally {
      await registry.shutdown()
    }
  })

  it("1: a start during a pending stop waits for it and then starts (no lost owner stop)", async () => {
    let release!: () => void
    const gate = new Promise<void>(resolve => {
      release = resolve
    })
    const { Reg, calls } = mockRegistry({ persistPath: join(home, "tunnels.json"), onStop: () => gate })
    const registry = new Reg()
    try {
      const desc = await as(operator, () =>
        registry.create({ provider: "cloudflare-token", targetPort: PORT, hostname: HOSTNAME, public: true }),
      )
      const stopping = registry.stop(desc.id)
      await new Promise(r => setTimeout(r, 0))
      expect(calls.stops).toBe(1)
      const starting = as(operator, () => registry.start(desc.id))
      await new Promise(r => setTimeout(r, 0))
      expect(calls.starts).toBe(1)
      release()
      const [stoppedOk, started] = await Promise.all([stopping, starting])
      expect(stoppedOk).toBe(true)
      expect(started).toMatchObject({ id: desc.id, status: "active" })
      expect(started.stoppedByOwner).toBeUndefined()
      expect(calls.starts).toBe(2)
    } finally {
      release()
      await registry.shutdown()
    }
  })

  it("2: a refused state write is reported for stop and start, and stop still stops the process", async () => {
    const persistPath = join(home, "tunnels.json")
    const first = mockRegistry({ persistPath })
    const registry = new first.Reg()
    try {
      const desc = await as(operator, () =>
        registry.create({ provider: "cloudflare-token", targetPort: PORT, hostname: HOSTNAME, public: true }),
      )
      // Replace the state file with a directory so the atomic rename fails.
      rmSync(persistPath, { force: true })
      mkdirSync(persistPath)
      await expect(registry.stop(desc.id)).rejects.toThrow(/could not save the tunnel stop on disk/)
      expect(first.calls.stops).toBe(1)
      expect(registry.get(desc.id)).toMatchObject({ status: "stopped", stoppedByOwner: true })
    } finally {
      rmSync(persistPath, { recursive: true, force: true })
      await registry.shutdown()
    }

    const second = mockRegistry({ persistPath })
    const reg2 = new second.Reg()
    try {
      const desc = await as(operator, () =>
        reg2.create({ provider: "cloudflare-token", targetPort: PORT, hostname: HOSTNAME, public: true }),
      )
      await reg2.stop(desc.id)
      rmSync(persistPath, { force: true })
      mkdirSync(persistPath)
      await expect(as(operator, () => reg2.start(desc.id))).rejects.toThrow(
        /could not clear the tunnel stop on disk/,
      )
      expect(reg2.get(desc.id)?.stoppedByOwner).toBe(true)
      expect(second.calls.starts).toBe(1)
    } finally {
      rmSync(persistPath, { recursive: true, force: true })
      await reg2.shutdown()
    }
  })

  it("3: a health-errored connector is still alive by its pid: shutdown stops it and reload adopts it", async () => {
    const first = mockRegistry()
    const regA = new first.Reg()
    try {
      const desc = await as(operator, () =>
        regA.create({ provider: "cloudflare-token", targetPort: PORT, hostname: HOSTNAME, public: true }),
      )
      first.calls.startOpts[0]!.onHealth!({ state: "error", reason: "crash loop", checkedAt: "t1" })
      expect(regA.get(desc.id)?.status).toBe("error")
      await regA.shutdown()
      expect(first.calls.stops).toBe(1)
      expect(regA.get(desc.id)).toMatchObject({ status: "stopped", pid: null })
    } finally {
      await regA.shutdown()
    }

    const persistPath = join(home, "tunnels-reload.json")
    writeFileSync(
      persistPath,
      JSON.stringify({
        savedAt: new Date().toISOString(),
        tunnels: [
          persistedTunnel({
            id: "tun-err",
            status: "error",
            pid: 900001,
            pidIdentity: "fp-900001",
            autostart: true,
          }),
        ],
      }),
    )
    const alive = new Set<number>([900001])
    const killed: number[] = []
    const second = mockRegistry({
      persistPath,
      isProcessAlive: pid => alive.has(pid),
      readProcessFingerprint: pid => (pid === 900001 ? "fp-900001" : null),
      killProcess: pid => {
        killed.push(pid)
        alive.delete(pid)
      },
    })
    const regB = new second.Reg()
    try {
      await outsideProof(() => regB.restoreOnBoot())
      expect(second.calls.starts).toBe(0)
      expect(regB.get("tun-err")).toMatchObject({ status: "active", pid: 900001 })
      expect(killed).toEqual([])
    } finally {
      await regB.shutdown()
    }
  })

  it("4: two simultaneous stops share the same wait and stop the provider once", async () => {
    let release!: () => void
    const gate = new Promise<void>(resolve => {
      release = resolve
    })
    const { Reg, calls } = mockRegistry({ onStop: () => gate })
    const registry = new Reg()
    try {
      const desc = await as(operator, () =>
        registry.create({ provider: "cloudflare-token", targetPort: PORT, hostname: HOSTNAME, public: true }),
      )
      const p1 = registry.stop(desc.id)
      const p2 = registry.stop(desc.id)
      await new Promise(r => setTimeout(r, 0))
      expect(calls.stops).toBe(1)
      let secondDone = false
      void p2.then(() => {
        secondDone = true
      })
      await Promise.resolve()
      expect(secondDone).toBe(false)
      release()
      await expect(Promise.all([p1, p2])).resolves.toEqual([true, true])
      expect(calls.stops).toBe(1)
      expect(registry.get(desc.id)).toMatchObject({ status: "stopped", stoppedByOwner: true })
    } finally {
      release()
      await registry.shutdown()
    }
  })

  it("1: stop during a pending start is saved at once and survives a reload", async () => {
    let releaseStart: (() => void) | undefined
    let gate: Promise<void> | null = null
    const persistPath = join(home, "tunnels.json")
    const first = mockRegistry({ persistPath, onStart: () => gate ?? undefined })
    const registry = new first.Reg()
    try {
      const desc = await as(operator, () =>
        registry.create({ provider: "cloudflare-token", targetPort: PORT, hostname: HOSTNAME, public: true }),
      )
      await registry.stop(desc.id)
      gate = new Promise<void>(resolve => {
        releaseStart = resolve
      })
      const starting = as(operator, () => registry.start(desc.id))
      for (let i = 0; i < 100 && first.calls.starts < 2; i++) {
        await new Promise(r => setTimeout(r, 5))
      }
      expect(first.calls.starts).toBe(2)
      const stopping = registry.stop(desc.id)
      const disk = JSON.parse(readFileSync(persistPath, "utf8")).tunnels as TunnelDescriptor[]
      expect(disk.find(t => t.id === desc.id)?.stoppedByOwner).toBe(true)
      releaseStart?.()
      gate = null
      await expect(stopping).resolves.toBe(true)
      await starting.catch(() => {})
      await registry.shutdown()
    } finally {
      releaseStart?.()
      gate = null
      await registry.shutdown().catch(() => {})
    }

    const second = mockRegistry({ persistPath })
    const reloaded = new second.Reg()
    try {
      await outsideProof(() => reloaded.restoreOnBoot())
      expect(second.calls.starts).toBe(0)
      expect(reloaded.list().find(t => t.provider === "cloudflare-token")?.status).toBe("stopped")
    } finally {
      await reloaded.shutdown()
    }
  })

  it("2: a provider stop that never settles is bounded and does not block delete or shutdown", async () => {
    const never = new Promise<void>(() => {})
    const { Reg, calls } = mockRegistry({ onStop: () => never, transitionTimeoutMs: 25 })
    const registry = new Reg()
    try {
      const desc = await as(operator, () =>
        registry.create({ provider: "cloudflare-token", targetPort: PORT, hostname: HOSTNAME, public: true }),
      )
      const t0 = Date.now()
      await expect(registry.stop(desc.id)).rejects.toThrow(/not confirmed/)
      expect(Date.now() - t0).toBeLessThan(1000)
      expect(calls.stops).toBe(1)
      expect(registry.get(desc.id)).toMatchObject({ pid: 900001, status: "error" })
      expect(registry.get(desc.id)?.lastError).toMatch(/not confirmed/)

      const t1 = Date.now()
      await expect(registry.delete(desc.id)).rejects.toThrow(/not confirmed/)
      expect(Date.now() - t1).toBeLessThan(1000)

      const t2 = Date.now()
      const outcome = await Promise.race([
        registry.shutdown().then(() => "done" as const),
        new Promise<"timeout">(resolve => setTimeout(() => resolve("timeout"), 1000)),
      ])
      expect(outcome).toBe("done")
      expect(Date.now() - t2).toBeLessThan(1000)
      expect(calls.stops).toBe(3)
    } finally {
      await registry.shutdown().catch(() => {})
    }
  })

  it("2b: a provider start that never settles is bounded and frees the queue", async () => {
    const never = new Promise<void>(() => {})
    let hang = false
    const { Reg, calls } = mockRegistry({
      onStart: () => (hang ? never : undefined),
      transitionTimeoutMs: 25,
      startTimeoutMs: 25,
    })
    const registry = new Reg()
    try {
      const desc = await as(operator, () =>
        registry.create({ provider: "cloudflare-token", targetPort: PORT, hostname: HOSTNAME, public: true }),
      )
      await registry.stop(desc.id)
      hang = true
      await expect(as(operator, () => registry.start(desc.id))).rejects.toThrow(/timed out/)
      hang = false
      // The queue is free: stop and shutdown settle promptly.
      await expect(registry.stop(desc.id)).resolves.toBe(true)
      const outcome = await Promise.race([
        registry.shutdown().then(() => "done" as const),
        new Promise<"timeout">(resolve => setTimeout(() => resolve("timeout"), 1000)),
      ])
      expect(outcome).toBe("done")
      expect(calls.starts).toBe(2)
    } finally {
      hang = false
      await registry.shutdown().catch(() => {})
    }
  })

  it("3: a failing provider stop or a living orphan keeps pid/fingerprint and says not confirmed", async () => {
    const first = mockRegistry({ failStop: true, readProcessFingerprint: () => "fp-900001" })
    const regA = new first.Reg()
    try {
      const desc = await as(operator, () =>
        regA.create({ provider: "cloudflare-token", targetPort: PORT, hostname: HOSTNAME, public: true }),
      )
      await expect(regA.stop(desc.id)).rejects.toThrow(/not confirmed/)
      expect(regA.get(desc.id)).toMatchObject({
        status: "error",
        pid: 900001,
        pidIdentity: "fp-900001",
      })
      expect(regA.get(desc.id)?.lastError).toMatch(/not confirmed/)
    } finally {
      await regA.shutdown().catch(() => {})
    }

    const persistPath = join(home, "tunnels.json")
    writeFileSync(
      persistPath,
      JSON.stringify({
        savedAt: new Date().toISOString(),
        tunnels: [
          persistedTunnel({ id: "tun-orphelin", status: "active", pid: 900001, pidIdentity: "fp-900001" }),
        ],
      }),
    )
    const alive = new Set<number>([900001])
    const killed: number[] = []
    const second = mockRegistry({
      persistPath,
      transitionTimeoutMs: 25,
      isProcessAlive: pid => alive.has(pid),
      readProcessFingerprint: pid => (pid === 900001 ? "fp-900001" : null),
      killProcess: pid => {
        killed.push(pid)
      },
    })
    const regB = new second.Reg()
    try {
      await expect(as(operator, () => regB.stop("tun-orphelin"))).rejects.toThrow(/not confirmed/)
      expect(killed).toEqual([900001])
      expect(regB.get("tun-orphelin")).toMatchObject({
        status: "error",
        pid: 900001,
        pidIdentity: "fp-900001",
      })
    } finally {
      await regB.shutdown().catch(() => {})
    }
  })

  it("4: a stop during orphan preparation prevents adoption", async () => {
    const persistPath = join(home, "tunnels.json")
    writeFileSync(
      persistPath,
      JSON.stringify({
        savedAt: new Date().toISOString(),
        tunnels: [
          persistedTunnel({ id: "tun-prep", status: "active", pid: 900001, pidIdentity: "fp-900001", autostart: true }),
        ],
      }),
    )
    let releaseCreds!: () => void
    const gate = new Promise<void>(resolve => {
      releaseCreds = resolve
    })
    let credReads = 0
    const alive = new Set<number>([900001])
    const logs: string[] = []
    const spec = mockRegistry({
      persistPath,
      transitionTimeoutMs: 60,
      onLog: line => logs.push(line),
      isProcessAlive: pid => alive.has(pid),
      readProcessFingerprint: pid => (pid === 900001 ? "fp-900001" : null),
      killProcess: () => {},
      creds: async slug => {
        if (slug !== "cloudflare-token") return null
        credReads++
        if (credReads >= 2) await gate
        return { hostname: HOSTNAME, connectorTokenFile: tokenFile }
      },
    })
    const registry = new spec.Reg()
    try {
      const restoring = outsideProof(() => registry.restoreOnBoot())
      await new Promise(r => setTimeout(r, 0))
      expect(credReads).toBe(2)
      const stopping = as(operator, () => registry.stop("tun-prep"))
      releaseCreds()
      await restoring
      expect(logs.some(line => line.includes("reusing running connector"))).toBe(false)
      expect(registry.get("tun-prep")?.status).not.toBe("active")
      await expect(stopping).rejects.toThrow(/not confirmed/)
    } finally {
      releaseCreds()
      await registry.shutdown().catch(() => {})
    }
  })

  it("1: a start that takes longer than its bound still stops the late connector", async () => {
    let release!: () => void
    let gate: Promise<void> | undefined
    const { Reg, calls } = mockRegistry({
      startTimeoutMs: 25,
      transitionTimeoutMs: 200,
      onStart: () => gate,
    })
    const registry = new Reg()
    try {
      const desc = await as(operator, () =>
        registry.create({ provider: "cloudflare-token", targetPort: PORT, hostname: HOSTNAME, public: true }),
      )
      await registry.stop(desc.id)
      expect(calls.stops).toBe(1)

      gate = new Promise<void>(resolve => {
        release = resolve
      })
      await expect(as(operator, () => registry.start(desc.id))).rejects.toThrow(/timed out/)
      expect(registry.get(desc.id)?.status).toBe("error")

      // The provider finishes spawning after the bound: the late child is
      // stopped and its pid is not left behind as a live connector.
      release()
      gate = undefined
      for (let i = 0; i < 100 && calls.stops < 2; i++) await new Promise(r => setTimeout(r, 5))
      await new Promise(r => setTimeout(r, 0))
      expect(calls.stops).toBe(2)
      expect(registry.get(desc.id)?.pid).toBeNull()
    } finally {
      release?.()
      gate = undefined
      await registry.shutdown().catch(() => {})
    }
  })

  it("2: a settled unconfirmed stop is retried by a new stop and never returns true while alive", async () => {
    const alive = new Set<number>([900001])
    let hangStop = true
    const never = new Promise<void>(() => {})
    const { Reg, calls } = mockRegistry({
      transitionTimeoutMs: 60,
      onStop: () => (hangStop ? never : Promise.resolve()),
      isProcessAlive: pid => alive.has(pid),
      readProcessFingerprint: pid => (pid === 900001 ? "fp-900001" : null),
    })
    const registry = new Reg()
    try {
      const desc = await as(operator, () =>
        registry.create({ provider: "cloudflare-token", targetPort: PORT, hostname: HOSTNAME, public: true }),
      )
      expect(desc).toMatchObject({ pid: 900001, pidIdentity: "fp-900001" })

      // First stop fails (provider.stop never settles); pid/fingerprint kept.
      await expect(registry.stop(desc.id)).rejects.toThrow(/not confirmed/)
      expect(calls.stops).toBe(1)
      expect(registry.get(desc.id)).toMatchObject({
        status: "error",
        pid: 900001,
        pidIdentity: "fp-900001",
      })

      // Second stop launches a real new attempt (provider.stop called again)
      // but still refuses to succeed while the process lives.
      hangStop = false
      await expect(registry.stop(desc.id)).rejects.toThrow(/not confirmed/)
      expect(calls.stops).toBe(2)
      expect(registry.get(desc.id)).toMatchObject({ pid: 900001, pidIdentity: "fp-900001" })
      const disk = JSON.parse(readFileSync(join(home, "tunnels.json"), "utf8")).tunnels as TunnelDescriptor[]
      expect(disk.find(t => t.id === desc.id)).toMatchObject({
        pid: 900001,
        pidIdentity: "fp-900001",
      })

      // No new start while the old connector lives; the owner stop stays on.
      await expect(as(operator, () => registry.start(desc.id))).rejects.toThrow(
        /live connector|stop not confirmed/,
      )
      expect(calls.starts).toBe(1)
      expect(registry.get(desc.id)?.stoppedByOwner).toBe(true)

      // A third stop waits for the confirmed exit, then succeeds and clears pid.
      setTimeout(() => alive.delete(900001), 10)
      await expect(registry.stop(desc.id)).resolves.toBe(true)
      expect(calls.stops).toBe(3)
      expect(registry.get(desc.id)).toMatchObject({ status: "stopped", pid: null })
    } finally {
      hangStop = false
      await registry.shutdown().catch(() => {})
    }
  })

  it("3: a reloaded orphan keeps its pid and fingerprint on disk until exit is confirmed", async () => {
    const persistPath = join(home, "tunnels.json")
    writeFileSync(
      persistPath,
      JSON.stringify({
        savedAt: new Date().toISOString(),
        tunnels: [
          persistedTunnel({ id: "tun-orphelin", status: "active", pid: 900001, pidIdentity: "fp-900001" }),
        ],
      }),
    )
    const alive = new Set<number>([900001])
    const killed: number[] = []
    const first = mockRegistry({
      persistPath,
      transitionTimeoutMs: 25,
      isProcessAlive: pid => alive.has(pid),
      readProcessFingerprint: pid => (pid === 900001 ? "fp-900001" : null),
      killProcess: pid => {
        killed.push(pid)
      },
    })
    const registry = new first.Reg()
    try {
      const stopping = as(operator, () => registry.stop("tun-orphelin"))
      // The write made before entering the transition queue must not drop the
      // live opaque pid/fingerprint of the reloaded orphan.
      const during = JSON.parse(readFileSync(persistPath, "utf8")).tunnels as TunnelDescriptor[]
      expect(during.find(t => t.id === "tun-orphelin")).toMatchObject({
        stoppedByOwner: true,
        pid: 900001,
        pidIdentity: "fp-900001",
      })
      await expect(stopping).rejects.toThrow(/not confirmed/)
      expect(killed).toEqual([900001])
      const after = JSON.parse(readFileSync(persistPath, "utf8")).tunnels as TunnelDescriptor[]
      expect(after.find(t => t.id === "tun-orphelin")).toMatchObject({
        status: "error",
        pid: 900001,
        pidIdentity: "fp-900001",
      })
    } finally {
      await registry.shutdown().catch(() => {})
    }

    // Boot reap: a token orphan still alive after the bounded SIGTERM wait is
    // kept on disk instead of being forgotten synchronously.
    const bootPath = join(home, "tunnels-boot.json")
    writeFileSync(
      bootPath,
      JSON.stringify({
        savedAt: new Date().toISOString(),
        tunnels: [
          persistedTunnel({
            id: "tun-boot",
            status: "error",
            pid: 900001,
            pidIdentity: "fp-900001",
            autostart: false,
          }),
        ],
      }),
    )
    const alive2 = new Set<number>([900001])
    const killed2: number[] = []
    const second = mockRegistry({
      persistPath: bootPath,
      transitionTimeoutMs: 25,
      isProcessAlive: pid => alive2.has(pid),
      readProcessFingerprint: pid => (pid === 900001 ? "fp-900001" : null),
      killProcess: pid => {
        killed2.push(pid)
      },
    })
    const boot = new second.Reg()
    try {
      await outsideProof(() => boot.restoreOnBoot())
      expect(killed2).toEqual([900001])
      const disk = JSON.parse(readFileSync(bootPath, "utf8")).tunnels as TunnelDescriptor[]
      expect(disk.find(t => t.id === "tun-boot")).toMatchObject({
        status: "error",
        pid: 900001,
        pidIdentity: "fp-900001",
      })
      expect(boot.get("tun-boot")).toMatchObject({
        status: "error",
        pid: 900001,
        pidIdentity: "fp-900001",
      })

      // Once the process is gone, a stop confirms and the disk drops the pid.
      alive2.delete(900001)
      await expect(as(operator, () => boot.stop("tun-boot"))).resolves.toBe(true)
      const cleared = JSON.parse(readFileSync(bootPath, "utf8")).tunnels as TunnelDescriptor[]
      expect(cleared.find(t => t.id === "tun-boot")?.pid).toBeNull()
    } finally {
      await boot.shutdown().catch(() => {})
    }
  })

  it("6a: owner start adopts an identified live orphan instead of spawning a second connector", async () => {
    const persistPath = join(home, "tunnels-adopt.json")
    writeFileSync(
      persistPath,
      JSON.stringify({
        savedAt: new Date().toISOString(),
        tunnels: [
          persistedTunnel({
            id: "tun-adopt",
            status: "active",
            pid: 900001,
            pidIdentity: "fp-900001",
            autostart: false,
          }),
        ],
      }),
    )
    const alive = new Set<number>([900001])
    const logs: string[] = []
    const killed: number[] = []
    const { Reg, calls } = mockRegistry({
      persistPath,
      isProcessAlive: pid => alive.has(pid),
      readProcessFingerprint: pid => (pid === 900001 ? "fp-900001" : null),
      killProcess: pid => {
        killed.push(pid)
        alive.delete(pid)
      },
      onLog: line => logs.push(line),
    })
    const registry = new Reg()
    try {
      expect(registry.get("tun-adopt")).toMatchObject({ status: "stopped", pid: null })
      const started = await as(operator, () => registry.start("tun-adopt"))
      expect(calls.starts).toBe(0)
      expect(started).toMatchObject({ status: "active", pid: 900001, pidIdentity: "fp-900001" })
      expect(killed).toEqual([])
      expect(logs.some(line => line.includes("reusing running connector"))).toBe(true)
    } finally {
      await registry.shutdown().catch(() => {})
    }
  })

  it("6b: owner start still refuses a stop-unconfirmed orphan and an unidentifiable live orphan", async () => {
    const pathA = join(home, "tunnels-unconfirmed.json")
    writeFileSync(
      pathA,
      JSON.stringify({
        savedAt: new Date().toISOString(),
        tunnels: [
          persistedTunnel({
            id: "tun-stop-unconfirmed",
            status: "active",
            pid: 900001,
            pidIdentity: "fp-900001",
            autostart: false,
          }),
        ],
      }),
    )
    const aliveA = new Set<number>([900001])
    const specA = mockRegistry({
      persistPath: pathA,
      transitionTimeoutMs: 25,
      isProcessAlive: pid => aliveA.has(pid),
      readProcessFingerprint: pid => (pid === 900001 ? "fp-900001" : null),
      killProcess: () => {},
    })
    const regA = new specA.Reg()
    try {
      await expect(as(operator, () => regA.stop("tun-stop-unconfirmed"))).rejects.toThrow(
        /not confirmed/,
      )
      await expect(as(operator, () => regA.start("tun-stop-unconfirmed"))).rejects.toThrow(
        /live connector|stop not confirmed/,
      )
      expect(specA.calls.starts).toBe(0)
    } finally {
      await regA.shutdown().catch(() => {})
    }

    const pathB = join(home, "tunnels-unidentified.json")
    writeFileSync(
      pathB,
      JSON.stringify({
        savedAt: new Date().toISOString(),
        tunnels: [
          persistedTunnel({
            id: "tun-unidentified",
            status: "active",
            pid: 900001,
            autostart: false,
          }),
        ],
      }),
    )
    const aliveB = new Set<number>([900001])
    const logs: string[] = []
    const killedB: number[] = []
    const specB = mockRegistry({
      persistPath: pathB,
      isProcessAlive: pid => aliveB.has(pid),
      readProcessFingerprint: () => null,
      killProcess: pid => killedB.push(pid),
      onLog: line => logs.push(line),
    })
    const regB = new specB.Reg()
    try {
      await expect(as(operator, () => regB.start("tun-unidentified"))).rejects.toThrow(
        /live connector|may still be up|stop not confirmed/,
      )
      expect(specB.calls.starts).toBe(0)
      expect(killedB).toEqual([])
      expect(logs.some(line => line.includes("900001") && /may still be up/i.test(line))).toBe(true)
      expect(regB.get("tun-unidentified")).toMatchObject({ status: "error" })
    } finally {
      await regB.shutdown().catch(() => {})
    }
  })

  it("5: the pid > 0 liveness rule stays limited to cloudflare-token", async () => {
    const persistPath = join(home, "tunnels.json")
    writeFileSync(
      persistPath,
      JSON.stringify({
        savedAt: new Date().toISOString(),
        tunnels: [
          {
            id: "tun-prov",
            provider: "cloudflare-provisioned",
            targetHost: "127.0.0.1",
            targetPort: 4000,
            publicUrl: "https://prov.example.test",
            status: "error",
            pid: 900001,
            createdAt: new Date().toISOString(),
            autostart: true,
          },
        ],
      }),
    )
    const { Reg } = mockRegistry({ persistPath })
    const registry = new Reg()
    try {
      expect(registry.get("tun-prov")).toMatchObject({ status: "error", pid: null })
      await registry.shutdown()
      expect(registry.get("tun-prov")?.status).toBe("error")
      expect(registry.get("tun-prov")?.pid).toBeNull()
    } finally {
      await registry.shutdown().catch(() => {})
    }
  })
})
