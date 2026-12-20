import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { EDGE_CONNECTING } from "../remote-providers/cloudflared-runner.js"
import { TunnelRegistry } from "../tunnels/registry.js"
import type {
  ProviderStartOptions,
  RemoteProvider,
  TunnelIdentity,
} from "../remote-providers/types.js"

interface Recorder {
  calls: string[]
  starts: ProviderStartOptions[]
  failDestroy?: boolean
}

function managedMock(rec: Recorder): RemoteProvider {
  return {
    id: "managed",
    async start(opts) {
      rec.starts.push(opts)
      rec.calls.push(`start ${opts.tunnel?.hostnames.join(",")}`)
      opts.onHealth?.({ state: "degraded", reason: EDGE_CONNECTING, checkedAt: "t0" })
      return { publicUrl: `https://${opts.tunnel!.hostnames[0]}`, pid: 42, tunnelId: "cf-tunnel-1" }
    },
    async stop() {
      rec.calls.push("stop")
    },
    async destroy(t: TunnelIdentity) {
      rec.calls.push(`destroy ${t.key} ${t.hostnames.join(",")}`)
      if (rec.failDestroy) throw new Error("cloudflare DELETE failed (500)")
    },
    async addHostname(t: TunnelIdentity, h: string) {
      rec.calls.push(`add ${h} to ${t.hostnames.join(",")}`)
    },
    async removeHostname(t: TunnelIdentity, h: string) {
      rec.calls.push(`remove ${h} from ${t.hostnames.join(",")}`)
    },
  }
}

let tmp: string
const live: TunnelRegistry[] = []

function makeRegistry(rec: Recorder) {
  const reg = new (class extends TunnelRegistry {
    protected override async pickProviderForTest(): Promise<RemoteProvider> {
      return managedMock(rec)
    }
  })({ persistPath: join(tmp, "tunnels.json"), workspace: tmp })
  live.push(reg)
  return reg
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "tunnel-managed-"))
})
afterEach(async () => {
  await Promise.all(live.splice(0).map(r => r.shutdown()))
  rmSync(tmp, { recursive: true, force: true })
})

describe("TunnelRegistry × cloudflare-managed", () => {
  it("requires a hostname and passes identity + hostnames to the provider", async () => {
    const rec: Recorder = { calls: [], starts: [] }
    const reg = makeRegistry(rec)
    await expect(
      reg.create({ provider: "cloudflare-managed", targetPort: 8081 }),
    ).rejects.toThrow(/requires "hostname"/)

    const desc = await reg.create({
      provider: "cloudflare-managed",
      targetPort: 8081,
      hostname: "WA.Example.com",
      name: "wa",
      autostart: true,
      public: true,
    })
    expect(desc.hostname).toBe("wa.example.com")
    expect(desc.hostnames).toEqual(["wa.example.com"])
    expect(desc.tunnelId).toBe("cf-tunnel-1")
    expect(desc.publicUrl).toBe("https://wa.example.com")
    expect(desc.health).toMatchObject({ state: "degraded" })
    expect(rec.starts[0]!.tunnel).toEqual({
      key: `wa-${desc.id.slice(0, 8)}`,
      hostnames: ["wa.example.com"],
    })
    expect(rec.starts[0]!.target).toEqual({ host: "127.0.0.1", port: 8081 })
  })

  it("health updates land in the descriptor; stop clears them", async () => {
    const rec: Recorder = { calls: [], starts: [] }
    const reg = makeRegistry(rec)
    const desc = await reg.create({
      provider: "cloudflare-managed",
      targetPort: 8081,
      hostname: "wa.example.com",
      public: true,
    })
    rec.starts[0]!.onHealth!({ state: "active", checkedAt: "t1" })
    expect(reg.get(desc.id)?.health).toEqual({ state: "active", checkedAt: "t1" })
    await reg.stop(desc.id)
    expect(reg.get(desc.id)?.health).toBeUndefined()
    // a late probe after stop is ignored
    rec.starts[0]!.onHealth!({ state: "error", reason: "late", checkedAt: "t2" })
    expect(reg.get(desc.id)?.health).toBeUndefined()
  })

  it("swap: add makes the new hostname primary and keeps the old; remove retires it", async () => {
    const rec: Recorder = { calls: [], starts: [] }
    const reg = makeRegistry(rec)
    const desc = await reg.create({
      provider: "cloudflare-managed",
      targetPort: 8081,
      hostname: "wa.example.com",
      name: "wa",
    })
    expect(desc.url).toMatch(/^https:\/\/wa\.example\.com\/\?t=/)

    const swapped = await reg.addHostname("wa", "wa.example.dev")
    expect(swapped.hostnames).toEqual(["wa.example.dev", "wa.example.com"])
    expect(swapped.hostname).toBe("wa.example.dev")
    expect(swapped.publicUrl).toBe("https://wa.example.dev")
    expect(swapped.url).toMatch(/^https:\/\/wa\.example\.dev\/\?t=/)
    await expect(reg.addHostname("wa", "wa.example.dev")).rejects.toThrow(/already routes/)
    // a hostname another live tunnel already owns for a different target is refused, and nothing is routed
    await reg.create({ provider: "cloudflare-managed", targetPort: 9090, hostname: "taken.example.com", name: "taken" })
    const callsBefore = rec.calls.length
    await expect(reg.addHostname("wa", "taken.example.com")).rejects.toThrow(/already served by active tunnel/)
    expect(rec.calls.length).toBe(callsBefore)

    const retired = await reg.removeHostname("wa", "wa.example.com")
    expect(retired.hostnames).toEqual(["wa.example.dev"])
    await expect(reg.removeHostname("wa", "wa.example.dev")).rejects.toThrow(/last hostname/)
    await expect(reg.removeHostname("wa", "nope.example.com")).rejects.toThrow(/does not route/)

    expect(rec.calls).toContain("add wa.example.dev to wa.example.com")
    expect(rec.calls).toContain("remove wa.example.com from wa.example.dev,wa.example.com")
  })

  it("delete: stop first, then destroy, then forget", async () => {
    const rec: Recorder = { calls: [], starts: [] }
    const reg = makeRegistry(rec)
    const desc = await reg.create({
      provider: "cloudflare-managed",
      targetPort: 8081,
      hostname: "wa.example.com",
      public: true,
    })
    expect(await reg.delete(desc.id)).toBe(true)
    expect(rec.calls.slice(-2)).toEqual(["stop", `destroy ${desc.id} wa.example.com`])
    expect(reg.get(desc.id)).toBeUndefined()
    expect(await reg.delete(desc.id)).toBe(false)
  })

  it("a failed remote delete keeps the descriptor with lastError", async () => {
    const rec: Recorder = { calls: [], starts: [], failDestroy: true }
    const reg = makeRegistry(rec)
    const desc = await reg.create({
      provider: "cloudflare-managed",
      targetPort: 8081,
      hostname: "wa.example.com",
      public: true,
    })
    await expect(reg.delete(desc.id)).rejects.toThrow(/DELETE failed/)
    expect(reg.get(desc.id)).toMatchObject({ status: "stopped", lastError: /DELETE failed/ })
  })

  it("cloudflare-provisioned: no hostname needed, the provider's assigned one is recorded", async () => {
    const rec: Recorder = { calls: [], starts: [] }
    const reg = new (class extends TunnelRegistry {
      protected override async pickProviderForTest(): Promise<RemoteProvider> {
        const base = managedMock(rec)
        return {
          ...base,
          async start(opts) {
            rec.starts.push(opts)
            return {
              publicUrl: "https://user-42.orchestrator.sh",
              pid: 7,
              tunnelId: "tun-1",
              hostnames: ["user-42.orchestrator.sh"],
            }
          },
        }
      }
    })({ persistPath: join(tmp, "tunnels.json"), workspace: tmp })
    live.push(reg)
    const desc = await reg.create({ provider: "cloudflare-provisioned", targetPort: 4870, public: true })
    expect(rec.starts[0]!.tunnel?.hostnames).toEqual([])
    expect(desc.hostname).toBe("user-42.orchestrator.sh")
    expect(desc.hostnames).toEqual(["user-42.orchestrator.sh"])
    expect(await reg.delete(desc.id)).toBe(true)
    expect(rec.calls.at(-1)).toBe(`destroy ${desc.id} user-42.orchestrator.sh`)
  })

  describe("cloudflare-provisioned root", () => {
    /** Provisioner mock that assigns `<n>.<root ?? default>` for an empty request. */
    function provisionedRegistry(rec: Recorder) {
      let n = 0
      const reg = new (class extends TunnelRegistry {
        protected override async pickProviderForTest(): Promise<RemoteProvider> {
          const base = managedMock(rec)
          return {
            ...base,
            async start(opts) {
              rec.starts.push(opts)
              const t = opts.tunnel!
              const hostnames =
                t.hostnames.length > 0 ? t.hostnames : [`h${++n}.${t.root ?? "tunnel.agentik.net"}`]
              return { publicUrl: `https://${hostnames[0]}`, pid: 7, tunnelId: "tun-1", hostnames }
            },
          }
        }
      })({ persistPath: join(tmp, "tunnels.json"), workspace: tmp })
      live.push(reg)
      return reg
    }

    it("stores the normalized root, hands it to the provider, and keeps it across a restore", async () => {
      const rec: Recorder = { calls: [], starts: [] }
      const reg = provisionedRegistry(rec)
      const desc = await reg.create({
        provider: "cloudflare-provisioned",
        targetPort: 4870,
        public: true,
        autostart: true,
        root: " AgentProto.Cloud. ",
      })
      expect(desc.root).toBe("agentproto.cloud")
      expect(rec.starts[0]!.tunnel).toMatchObject({ hostnames: [], root: "agentproto.cloud" })
      expect(desc.hostname).toBe("h1.agentproto.cloud")
      await reg.shutdown()

      const reg2 = provisionedRegistry(rec)
      expect(reg2.get(desc.id)?.root).toBe("agentproto.cloud")
      await reg2.restoreOnBoot()
      expect(rec.starts.at(-1)!.tunnel).toMatchObject({
        hostnames: ["h1.agentproto.cloud"],
        root: "agentproto.cloud",
      })
    })

    it("refuses a root on any other provider, and an empty one", async () => {
      const rec: Recorder = { calls: [], starts: [] }
      const reg = makeRegistry(rec)
      await expect(
        reg.create({
          provider: "cloudflare-managed",
          targetPort: 8081,
          hostname: "wa.example.com",
          public: true,
          root: "agentproto.cloud",
        }),
      ).rejects.toThrow(/only supported by cloudflare-provisioned/)
      await expect(
        reg.create({ provider: "cloudflare-provisioned", targetPort: 8081, public: true, root: "  " }),
      ).rejects.toThrow(/non-empty domain/)
      expect(rec.starts).toHaveLength(0)
      expect(reg.list()).toHaveLength(0)
    })

    it("ensureKeyed: a new root restarts the tunnel and lets the service assign a name under it", async () => {
      const rec: Recorder = { calls: [], starts: [] }
      const reg = provisionedRegistry(rec)
      const input = { key: "chat", provider: "cloudflare-provisioned", targetPort: 4870, public: true }
      const first = await reg.ensureKeyed(input)
      expect(first.hostname).toBe("h1.tunnel.agentik.net")
      expect(await reg.ensureKeyed(input)).toMatchObject({ id: first.id, hostname: "h1.tunnel.agentik.net" })
      expect(rec.starts).toHaveLength(1)

      const moved = await reg.ensureKeyed({ ...input, root: "agentproto.cloud" })
      expect(moved.id).toBe(first.id)
      expect(rec.starts).toHaveLength(2)
      expect(rec.starts[1]!.tunnel).toMatchObject({ key: "chat", hostnames: [], root: "agentproto.cloud" })
      expect(moved).toMatchObject({ root: "agentproto.cloud", hostname: "h2.agentproto.cloud" })
    })
  })

  it("restored (stopped) entries can still be swapped and deleted", async () => {
    const rec: Recorder = { calls: [], starts: [] }
    const reg = makeRegistry(rec)
    const desc = await reg.create({
      provider: "cloudflare-managed",
      targetPort: 8081,
      hostname: "wa.example.com",
      public: true,
    })
    await reg.shutdown()

    const reg2 = makeRegistry(rec)
    const restored = reg2.get(desc.id)
    expect(restored?.status).toBe("stopped")
    expect(restored?.health).toBeUndefined()
    await reg2.addHostname(desc.id, "wa2.example.com")
    expect(await reg2.delete(desc.id)).toBe(true)
    expect(rec.calls.at(-1)).toBe(`destroy ${desc.id} wa2.example.com,wa.example.com`)
  })
})

describe("gateway guard: never publish the daemon itself without authentication", () => {
  function guardedRegistry(rec: Recorder, isProtected: () => boolean) {
    const reg = new (class extends TunnelRegistry {
      protected override async pickProviderForTest(): Promise<RemoteProvider> {
        return managedMock(rec)
      }
    })({
      persistPath: join(tmp, "tunnels.json"),
      workspace: tmp,
      gatewayGuard: { port: 18790, isProtected },
    })
    live.push(reg)
    return reg
  }

  it("refuses a public tunnel to the gateway port while unprotected, before anything starts", async () => {
    const rec: Recorder = { calls: [], starts: [] }
    const reg = guardedRegistry(rec, () => false)
    await expect(
      reg.create({ provider: "cloudflare-provisioned", targetPort: 18790, public: true }),
    ).rejects.toThrow(/refusing a public tunnel to this daemon's own port 18790/)
    expect(rec.starts).toHaveLength(0)
    expect(reg.list()).toHaveLength(0)
  })

  it("allows it behind the access guard, to another port, or once bearer mode is on", async () => {
    const rec: Recorder = { calls: [], starts: [] }
    let protectedNow = false
    const reg = guardedRegistry(rec, () => protectedNow)
    await reg.create({ provider: "cloudflare-provisioned", targetPort: 18790 }) // private
    await reg.create({ provider: "cloudflare-provisioned", targetPort: 4871, public: true })
    protectedNow = true
    await reg.create({ provider: "cloudflare-provisioned", targetPort: 18790, public: true })
    expect(rec.starts).toHaveLength(3)
  })

  it("an autostart tunnel restored after bearer mode was turned off comes back as error, not open", async () => {
    const rec: Recorder = { calls: [], starts: [] }
    let protectedNow = true
    const reg = guardedRegistry(rec, () => protectedNow)
    const desc = await reg.create({
      provider: "cloudflare-provisioned",
      targetPort: 18790,
      public: true,
      autostart: true,
    })
    await reg.shutdown()

    protectedNow = false
    const reg2 = guardedRegistry(rec, () => protectedNow)
    const startsBefore = rec.starts.length
    await reg2.restoreOnBoot()
    expect(rec.starts.length).toBe(startsBefore)
    expect(reg2.get(desc.id)).toMatchObject({ status: "error", lastError: /refusing a public tunnel/ })
  })

  it("an autostart tunnel left in error by the guard is relaunched once the gateway is protected", async () => {
    const rec: Recorder = { calls: [], starts: [] }
    const reg = guardedRegistry(rec, () => true)
    const desc = await reg.create({
      provider: "cloudflare-provisioned",
      targetPort: 18790,
      public: true,
      autostart: true,
    })
    await reg.shutdown()

    // Boot with the gateway unprotected: refused, persisted as error.
    const reg2 = guardedRegistry(rec, () => false)
    await reg2.restoreOnBoot()
    expect(reg2.get(desc.id)).toMatchObject({ status: "error" })
    await reg2.shutdown()

    // Next restore with the gate up: the errored entry is retried.
    const startsBefore = rec.starts.length
    const reg3 = guardedRegistry(rec, () => true)
    expect(reg3.get(desc.id)).toMatchObject({ status: "error" })
    await reg3.restoreOnBoot()
    expect(rec.starts.length).toBe(startsBefore + 1)
    expect(reg3.get(desc.id)).toMatchObject({ status: "active" })
  })

  it("does not retry an errored tunnel that is not autostart", async () => {
    const rec: Recorder = { calls: [], starts: [] }
    const reg = guardedRegistry(rec, () => true)
    const desc = await reg.create({ provider: "cloudflare-provisioned", targetPort: 4871, public: true, autostart: false })
    expect(desc.autostart).toBe(false)
    await reg.shutdown()
    const startsBefore = rec.starts.length
    const reg2 = guardedRegistry(rec, () => true)
    await reg2.restoreOnBoot()
    expect(rec.starts.length).toBe(startsBefore)
    expect(reg2.get(desc.id)).toMatchObject({ status: "stopped" })
  })
})
