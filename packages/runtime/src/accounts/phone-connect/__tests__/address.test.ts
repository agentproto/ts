import { describe, expect, it } from "vitest"

import type { FetchLike } from "../../../remote-providers/cloudflare-api.js"
import { cloudflareProvisionedTunnelProvider } from "../../../remote-providers/cloudflare-provisioned.js"
import type { TunnelHealth } from "../../../remote-providers/types.js"
import { quickTunnelProvider } from "../../../remote-providers/quick.js"
import {
  assertGateTarget,
  createGateAddress,
  GateOpenAbortedError,
  GATE_LEASE_MS,
  type GateAddressOptions,
  type CloseReason,
} from "../address.js"
import {
  exchangeProvisioningAuthorization,
  ProvisioningAuthorizationError,
  revokeProvisioningAuthorization,
  type ProvisioningAuthorization,
} from "../provisioning.js"
import { FakeProvisioner, ROOT, signFor } from "./fake-provisioner.js"
import { fakeSpawner, flush, ManualClock } from "./support.js"

const PROVISIONER = "https://provisioner.example.test"
const BOT = "bot-1"
const DAEMON_PORT = 4891

function world(installation = "inst-A") {
  const clock = new ManualClock()
  const prov = new FakeProvisioner(() => clock.t)
  const sp = fakeSpawner()
  const events: Array<{ type: string; reason?: CloseReason }> = []
  const revoked: ProvisioningAuthorization[] = []
  const healths: Array<(h: TunnelHealth) => void> = []
  let authorizations = 0
  const authorize = async () => {
    authorizations++
    return exchangeProvisioningAuthorization({
      provisionerUrl: PROVISIONER,
      botId: BOT,
      installationId: installation,
      openingId: `opening-${authorizations}`,
      proof: prov.proofFor(BOT, installation),
      sign: signFor(installation),
      fetch: prov.fetch,
      now: () => prov.now,
    })
  }
  const opts: GateAddressOptions = {
    provisionerUrl: PROVISIONER,
    root: ROOT,
    daemonPorts: [DAEMON_PORT],
    authorize,
    revoke: async a => {
      revoked.push(a)
      await revokeProvisioningAuthorization(PROVISIONER, a, prov.fetch)
    },
    workspace: "/tmp/pc-test",
    clock,
    onEvent: e => events.push(e),
    providerDeps: { fetch: prov.fetch, spawner: sp.spawner, healthIntervalMs: 0, publicDns: false },
    // wraps the real provider only to capture the health callback
    buildProvider: creds => {
      const p = cloudflareProvisionedTunnelProvider(creds, { fetch: prov.fetch, spawner: sp.spawner, healthIntervalMs: 0, publicDns: false })
      const start = p.start.bind(p)
      p.start = o => {
        if (o.onHealth) healths.push(o.onHealth)
        return start(o)
      }
      return p
    },
  }
  return { prov, clock, sp, events, revoked, healths, opts, authorizations: () => authorizations }
}

const target = { host: "127.0.0.1", port: 51_234 }

describe("gate address", () => {
  it("opens one dedicated provisioned tunnel pointed at the door's port, with a bounded lease", async () => {
    const w = world()
    const a = createGateAddress(w.opts)
    const o = await a.open(target)
    expect(o.host.endsWith(`.${ROOT}`)).toBe(true)
    expect(o.publicUrl).toBe(`https://${o.host}`)
    expect(o.expiresAt - w.clock.now()).toBe(GATE_LEASE_MS)
    const put = w.prov.reservations.get("inst-A")!
    expect(put.service).toBe("http://127.0.0.1:51234")
    expect(put.expiresAt - w.prov.now).toBeLessThanOrEqual(GATE_LEASE_MS)
    expect(w.prov.leasesAsked).toEqual([1800]) // the service is told, so it can expire the reservation itself
    expect(w.sp.procs).toHaveLength(1)
    expect(a.state()).toMatchObject({ phase: "open", operationId: o.operationId })
    expect(a.isCurrent(o.operationId)).toBe(true)
    // the connector received the tunnel's token in its environment, never in its arguments
    expect(JSON.stringify(w.sp.requests[0]!.args ?? [])).not.toContain("connector-secret")
    await a.close("cancelled")
  })

  it("runs the connector over TCP only (http2), for machines whose egress rules cannot express UDP", async () => {
    const w = world()
    const a = createGateAddress({ ...w.opts, buildProvider: undefined })
    await a.open(target)
    expect(w.sp.requests[0]!.args).toEqual(["tunnel", "--no-autoupdate", "--protocol", "http2", "run"])
    await a.close("cancelled")
  })

  it("starts closed and does nothing by itself, restart included", async () => {
    const w = world()
    const a = createGateAddress(w.opts)
    await w.clock.run(2 * 60 * 60_000)
    expect(a.state()).toEqual({ phase: "closed" })
    expect(w.prov.requests).toHaveLength(0)
    expect(w.sp.procs).toHaveLength(0)
  })

  it("refuses a target that is not the door's: the daemon's port, a non-loopback host, a bad port", () => {
    expect(() => assertGateTarget({ host: "127.0.0.1", port: DAEMON_PORT }, [DAEMON_PORT])).toThrow(/daemon/)
    expect(() => assertGateTarget({ host: "0.0.0.0", port: 5000 }, [])).toThrow(/loopback/)
    expect(() => assertGateTarget({ host: "10.0.0.5", port: 5000 }, [])).toThrow(/loopback/)
    expect(() => assertGateTarget({ host: "localhost", port: 5000 }, [])).toThrow(/loopback/)
    expect(() => assertGateTarget({ host: "127.0.0.1", port: 0 }, [])).toThrow(/port/)
    expect(() => assertGateTarget({ host: "127.0.0.1", port: 70_000 }, [])).toThrow(/port/)
    expect(() => assertGateTarget({ host: "127.0.0.1", port: 5000 }, [])).not.toThrow()
  })

  it("rejects a daemon port before asking for any authorization", async () => {
    const w = world()
    const a = createGateAddress(w.opts)
    await expect(a.open({ host: "127.0.0.1", port: DAEMON_PORT })).rejects.toThrow(/daemon/)
    expect(w.authorizations()).toBe(0)
    expect(w.prov.requests).toHaveLength(0)
  })

  describe("only the provisioned tunnel", () => {
    it("never builds a quick tunnel, even if asked to", async () => {
      const w = world()
      const a = createGateAddress({ ...w.opts, buildProvider: () => quickTunnelProvider() })
      await expect(a.open(target)).rejects.toThrow(/cloudflare-provisioned/)
      expect(a.state().phase).toBe("closed")
      expect(w.sp.procs).toHaveLength(0)
    })

    it("refuses an address under trycloudflare.com or outside the door's domain, and closes", async () => {
      for (const host of ["abc.trycloudflare.com", "trycloudflare.com", `x.${ROOT}.evil.test`, "doors.example.test"]) {
        const w = world()
        const real = w.opts.buildProvider!
        const a = createGateAddress({
          ...w.opts,
          buildProvider: creds => {
            const p = real(creds)
            const start = p.start.bind(p)
            p.start = async o => ({ ...(await start(o)), publicUrl: `https://${host}`, hostnames: [host] })
            return p
          },
        })
        await expect(a.open(target), host).rejects.toThrow(/outside the door's domain/)
        expect(a.state().phase).toBe("closed")
        expect(w.prov.reservations.size).toBe(0)
        expect(w.sp.procs.every(p => p.killed)).toBe(true)
      }
    })

    it("has no setting that picks another provider", () => {
      const keys = Object.keys(world().opts)
      expect(keys.some(k => /provider(Slug|Id)|tunnelType|quick/i.test(k))).toBe(false)
    })
  })

  describe("provisioning authorization, isolated per installation", () => {
    it("is given only for a fresh proof of this bot and this installation, with the installation's signature", async () => {
      const prov = new FakeProvisioner()
      const base = { provisionerUrl: PROVISIONER, openingId: "o1", fetch: prov.fetch, now: () => prov.now }
      const proof = prov.proofFor(BOT, "inst-A")
      await expect(exchangeProvisioningAuthorization({ ...base, botId: BOT, installationId: "inst-A", proof, sign: signFor("inst-A") })).resolves.toMatchObject({ token: expect.stringMatching(/^pca_/) })
      // another bot
      await expect(exchangeProvisioningAuthorization({ ...base, botId: "bot-2", installationId: "inst-A", proof, sign: signFor("inst-A") })).rejects.toBeInstanceOf(ProvisioningAuthorizationError)
      // another installation, with a proof that was not made for it
      await expect(exchangeProvisioningAuthorization({ ...base, botId: BOT, installationId: "inst-B", proof, sign: signFor("inst-B") })).rejects.toMatchObject({ status: 403 })
      // an unknown or stale proof
      await expect(exchangeProvisioningAuthorization({ ...base, botId: BOT, installationId: "inst-A", proof: "stale", sign: signFor("inst-A") })).rejects.toMatchObject({ code: "proof_refused" })
      // a proof seen by someone who does not hold the installation's key
      await expect(exchangeProvisioningAuthorization({ ...base, botId: BOT, installationId: "inst-A", proof, sign: signFor("inst-X") })).rejects.toMatchObject({ code: "possession_refused" })
    })

    it("two installations hold one tunnel each, and neither can touch the other's", async () => {
      const prov = new FakeProvisioner()
      const exch = (inst: string, n: number) =>
        exchangeProvisioningAuthorization({ provisionerUrl: PROVISIONER, botId: BOT, installationId: inst, openingId: `o${n}`, proof: prov.proofFor(BOT, inst), sign: signFor(inst), fetch: prov.fetch, now: () => prov.now })
      const [a, b] = [await exch("inst-A", 1), await exch("inst-B", 2)]
      const call = (method: string, key: string, tok: string, body?: object) =>
        prov.fetch(`${PROVISIONER}/v1/tunnels/${key}`, { method, headers: { authorization: `Bearer ${tok}` }, ...(body ? { body: JSON.stringify(body) } : {}) })
      expect((await call("PUT", "phone-connect", a.token, { service: "http://127.0.0.1:5000", hostnames: [] })).status).toBe(200)
      expect((await call("PUT", "phone-connect", b.token, { service: "http://127.0.0.1:5001", hostnames: [] })).status).toBe(200)
      expect(prov.reservations.size).toBe(2)
      // a second tunnel for the same installation: no
      expect((await call("PUT", "another", a.token, { service: "http://127.0.0.1:5000", hostnames: [] })).status).toBe(403)
      // a hostname of its own choosing, or another domain: no
      expect((await call("PUT", "phone-connect", a.token, { service: null, hostnames: ["x.evil.test"] })).status).toBe(403)
      expect((await call("PUT", "phone-connect", a.token, { service: null, hostnames: [], root: "evil.test" })).status).toBe(403)
      // A's deletion leaves B's reservation alone
      expect((await call("DELETE", "phone-connect", a.token)).status).toBe(204)
      expect([...prov.reservations.keys()]).toEqual(["inst-B"])
      expect((await call("DELETE", "phone-connect", a.token)).status).toBe(404)
      // no token, a made-up token
      expect((await call("PUT", "phone-connect", "", { service: null, hostnames: [] })).status).toBe(401)
      expect((await call("PUT", "phone-connect", "pca_nope", { service: null, hostnames: [] })).status).toBe(401)
    })

    it("is short and revocable: after revocation or its end it opens nothing", async () => {
      const prov = new FakeProvisioner()
      const a = await exchangeProvisioningAuthorization({ provisionerUrl: PROVISIONER, botId: BOT, installationId: "inst-A", openingId: "o", proof: prov.proofFor(BOT, "inst-A"), sign: signFor("inst-A"), fetch: prov.fetch, now: () => prov.now })
      expect(a.expiresAt - prov.now).toBeLessThanOrEqual(35 * 60_000)
      const put = () => prov.fetch(`${PROVISIONER}/v1/tunnels/phone-connect`, { method: "PUT", headers: { authorization: `Bearer ${a.token}` }, body: JSON.stringify({ service: null, hostnames: [] }) })
      expect((await put()).status).toBe(200)
      expect(await revokeProvisioningAuthorization(PROVISIONER, a, prov.fetch)).toBe(true)
      expect((await put()).status).toBe(401)
    })

    it("is asked for again at every opening and revoked at every close", async () => {
      const w = world()
      const a = createGateAddress(w.opts)
      await a.open(target)
      await a.close("success")
      await a.open(target)
      await a.close("success")
      expect(w.authorizations()).toBe(2)
      expect(w.revoked).toHaveLength(2)
      expect(new Set(w.revoked.map(r => r.token)).size).toBe(2)
    })

    it("gives up on a provisioner that does not answer", async () => {
      const hung: FetchLike = (_url, init) => new Promise((_res, rej) => init?.signal?.addEventListener("abort", () => rej(init.signal!.reason)))
      await expect(
        exchangeProvisioningAuthorization({ provisionerUrl: PROVISIONER, botId: BOT, installationId: "i", openingId: "o", proof: "p", sign: signFor("i"), fetch: hung, timeoutMs: 20 }),
      ).rejects.toBeDefined()
      expect(await revokeProvisioningAuthorization(PROVISIONER, { token: "t", expiresAt: 1 }, async () => {
        throw new Error("down")
      })).toBe(false)
    })

    it("refuses an authorization too short for a useful lease, and an insecure provisioner URL", async () => {
      const w = world()
      const a = createGateAddress({ ...w.opts, authorize: async () => ({ token: "pca_x", expiresAt: w.clock.now() + 10_000 }) })
      await expect(a.open(target)).rejects.toThrow(/too short/)
      await expect(
        exchangeProvisioningAuthorization({ provisionerUrl: "http://provisioner.example.test", botId: BOT, installationId: "i", openingId: "o", proof: "p", sign: signFor("i") }),
      ).rejects.toThrow(/https/)
    })
  })

  describe("closing", () => {
    it("on success: connector stopped, reservation deleted, authorization revoked, operation invalid", async () => {
      const w = world()
      const a = createGateAddress(w.opts)
      const o = await a.open(target)
      await a.close("success")
      expect(w.sp.procs.every(p => p.killed)).toBe(true)
      expect(w.prov.reservations.size).toBe(0)
      expect(w.revoked).toHaveLength(1)
      expect(a.isCurrent(o.operationId)).toBe(false)
      expect(a.state()).toMatchObject({ phase: "closed", remote: "released" })
      expect(w.events.map(e => e.type)).toEqual(["opened", "released", "closed"])
    })

    it("closes at 30 minutes, on its own", async () => {
      const w = world()
      const a = createGateAddress(w.opts)
      await a.open(target)
      await w.clock.run(GATE_LEASE_MS - 1_000)
      expect(a.state().phase).toBe("open")
      await w.clock.run(2_000)
      expect(a.state().phase).toBe("closed")
      expect(w.events.at(-1)).toEqual({ type: "closed", reason: "lease_expired" })
      expect(w.prov.reservations.size).toBe(0)
    })

    it("a lease cannot be longer than 30 minutes, whatever is asked", async () => {
      const w = world()
      const a = createGateAddress({ ...w.opts, leaseMs: 6 * 60 * 60_000 })
      const o = await a.open(target)
      expect(o.expiresAt - w.clock.now()).toBe(GATE_LEASE_MS)
      await a.close("cancelled")
    })

    it("closes when the connector stays down, not when it comes back in time", async () => {
      const w = world()
      const a = createGateAddress(w.opts)
      await a.open(target)
      const health = (state: TunnelHealth["state"]) => w.healths[0]!({ state, checkedAt: "now" })
      health("error")
      await w.clock.run(30_000)
      health("active")
      await w.clock.run(120_000)
      expect(a.state().phase).toBe("open")
      health("error")
      await w.clock.run(61_000)
      expect(a.state().phase).toBe("closed")
      expect(w.events.at(-1)).toEqual({ type: "closed", reason: "network_lost" })
      expect(w.prov.reservations.size).toBe(0)
    })

    it("closes after a pause of the machine, before anything else runs", async () => {
      const w = world()
      const a = createGateAddress(w.opts)
      const o = await a.open(target)
      await w.clock.jump(10 * 60_000)
      expect(a.state().phase).toBe("closed")
      expect(a.isCurrent(o.operationId)).toBe(false)
      expect(w.events.at(-1)).toEqual({ type: "closed", reason: "wake" })
      expect(w.sp.procs.every(p => p.killed)).toBe(true)
    })

    it("with the network down: the connector stops at once, the deletion waits and is retried, then done", async () => {
      const w = world()
      const a = createGateAddress(w.opts)
      await a.open(target)
      w.prov.offline = true
      await a.close("cancelled")
      expect(w.sp.procs.every(p => p.killed)).toBe(true)
      expect(a.state()).toMatchObject({ phase: "closed", remote: "pending" })
      expect(w.prov.reservations.size).toBe(1) // still there, nobody could reach the service
      await w.clock.run(60_000) // still offline: keeps trying
      expect(a.state().remote).toBe("pending")
      w.prov.offline = false
      await w.clock.run(20_000)
      expect(a.state().remote).toBe("released")
      expect(w.prov.reservations.size).toBe(0)
      expect(w.revoked).toHaveLength(1)
    })

    it("with the network down for good: the service's own expiry removes the reservation, and the client gives up at the lease's end", async () => {
      const w = world()
      const a = createGateAddress(w.opts)
      await a.open(target)
      w.prov.offline = true
      await a.close("network_lost")
      await w.clock.run(GATE_LEASE_MS + 60_000)
      w.prov.advance(GATE_LEASE_MS + 60_000)
      expect(a.state().remote).toBe("abandoned")
      expect(w.prov.reservations.size).toBe(0) // the lease sent with the reservation ended it
      expect(w.events.some(e => e.type === "release_abandoned")).toBe(true)
    })

    it("with a stable address: the same address comes back, and in between nothing stays reserved", async () => {
      const w = world()
      const a = createGateAddress(w.opts)
      const first = await a.open(target)
      await a.close("success")
      expect(w.prov.reservations.size).toBe(0)
      const second = await a.open({ host: "127.0.0.1", port: 51_999 })
      expect(second.host).toBe(first.host)
      expect(second.operationId).not.toBe(first.operationId)
      await a.close("success")
    })

    it("closing twice, or when closed, is harmless", async () => {
      const w = world()
      const a = createGateAddress(w.opts)
      await a.close("cancelled")
      await a.open(target)
      await Promise.all([a.close("cancelled"), a.close("withdrawn")])
      await a.close("cancelled")
      expect(w.events.filter(e => e.type === "closed")).toHaveLength(1)
    })
  })

  describe("concurrent starts and wake", () => {
    it("two openings at once make one tunnel, one authorization, one operation", async () => {
      const w = world()
      const a = createGateAddress(w.opts)
      const [x, y] = await Promise.all([a.open(target), a.open(target)])
      expect(y).toBe(x)
      expect(w.authorizations()).toBe(1)
      expect(w.sp.procs).toHaveLength(1)
      expect(w.prov.requests.filter(r => r.method === "PUT")).toHaveLength(1)
      await a.close("cancelled")
    })

    it("a close while the authorization is being obtained cancels the start and revokes what arrives", async () => {
      const w = world()
      let release!: (a: ProvisioningAuthorization) => void
      const a = createGateAddress({ ...w.opts, authorize: () => new Promise(r => (release = r)) })
      const opening = a.open(target)
      const failed = opening.catch(e => e)
      await flush()
      await a.close("cancelled")
      release({ token: "pca_late", expiresAt: w.clock.now() + 35 * 60_000 })
      expect(await failed).toBeInstanceOf(GateOpenAbortedError)
      expect(w.sp.procs).toHaveLength(0)
      expect(w.prov.requests.filter(r => r.path.startsWith("/v1/tunnels"))).toHaveLength(0)
      expect(w.revoked.map(r => r.token)).toEqual(["pca_late"])
      expect(a.state().phase).toBe("closed")
    })

    it("a close while the service is making the tunnel leaves no connector and no reservation", async () => {
      const w = world()
      let unblock!: () => void
      const gate = new Promise<void>(r => (unblock = r))
      const slow = w.prov.fetch
      const a = createGateAddress({
        ...w.opts,
        buildProvider: creds =>
          cloudflareProvisionedTunnelProvider(creds, {
            fetch: async (url, init) => {
              if (init?.method === "PUT") await gate
              return slow(url, init)
            },
            spawner: w.sp.spawner,
            healthIntervalMs: 0,
            publicDns: false,
          }),
      })
      const failed = a.open(target).catch(e => e)
      await flush()
      const closing = a.close("cancelled")
      await flush()
      // the deletion waits for the start in flight: it must be the last word, not race the PUT
      expect(w.prov.requests.filter(r => r.method === "DELETE" && r.path.startsWith("/v1/tunnels"))).toHaveLength(0)
      unblock()
      await closing
      const tunnelCalls = w.prov.requests.filter(r => r.path.startsWith("/v1/tunnels")).map(r => r.method)
      expect(tunnelCalls).toEqual(["PUT", "DELETE"])
      expect(await failed).toBeInstanceOf(GateOpenAbortedError)
      expect(w.sp.procs.filter(p => !p.killed)).toHaveLength(0)
      expect(w.prov.reservations.size).toBe(0)
      expect(a.state().phase).toBe("closed")
    })

    it("a new opening after a wake starts from scratch: new operation, new authorization, nothing carried over", async () => {
      const w = world()
      const a = createGateAddress(w.opts)
      const before = await a.open(target)
      await w.clock.jump(10 * 60_000)
      const after = await a.open(target)
      expect(after.operationId).not.toBe(before.operationId)
      expect(a.isCurrent(before.operationId)).toBe(false)
      expect(w.authorizations()).toBe(2)
      await a.close("cancelled")
    })

    it("a failed start closes the door and removes what it made", async () => {
      const w = world()
      w.prov.validProofs.clear()
      const a = createGateAddress({
        ...w.opts,
        authorize: async () => {
          throw new ProvisioningAuthorizationError(403, "proof_refused")
        },
      })
      await expect(a.open(target)).rejects.toBeInstanceOf(ProvisioningAuthorizationError)
      expect(a.state().phase).toBe("closed")
      await expect(a.open(target)).rejects.toBeInstanceOf(ProvisioningAuthorizationError) // can try again
    })
  })

  describe("review findings", () => {
    it("a deletion still being retried for an earlier opening never touches the next opening's reservation", async () => {
      const w = world()
      const a = createGateAddress(w.opts)
      await a.open(target)
      w.prov.offline = true
      await a.close("network_lost")
      expect(a.state().remote).toBe("pending")
      w.prov.offline = false
      const second = await a.open(target) // before the retry fires
      expect(w.revoked).toHaveLength(1) // the old authorization stopped at the new opening
      await w.clock.run(60_000)
      expect(w.prov.reservations.size).toBe(1) // the new reservation is still there
      expect(a.state()).toMatchObject({ phase: "open", operationId: second.operationId })
      expect(a.state().remote).toBeUndefined()
      expect(w.events.filter(e => e.type === "released" || e.type === "release_abandoned")).toHaveLength(0)
      await a.close("success")
      expect(w.prov.reservations.size).toBe(0)
    })

    it("the lease ends at 30 minutes from the start of the opening (or the authorization's end), however long the tunnel took", async () => {
      const w = world()
      let unblock!: () => void
      const gate = new Promise<void>(r => (unblock = r))
      const a = createGateAddress({
        ...w.opts,
        buildProvider: creds =>
          cloudflareProvisionedTunnelProvider(creds, {
            fetch: async (url, init) => {
              if (init?.method === "PUT") await gate
              return w.prov.fetch(url, init)
            },
            spawner: w.sp.spawner,
            healthIntervalMs: 0,
            publicDns: false,
          }),
      })
      const started = w.clock.now()
      const opening = a.open(target)
      await flush()
      w.clock.t += 5 * 60_000 // the service is slow
      unblock()
      const o = await opening
      expect(o.expiresAt).toBe(started + GATE_LEASE_MS)
      expect(w.prov.leasesAsked).toEqual([1800])
      await a.close("cancelled")
      // an authorization that ends sooner bounds the lease
      const b = createGateAddress({ ...w.opts, authorize: async () => ({ ...(await w.opts.authorize()), expiresAt: w.clock.now() + 10 * 60_000 }) })
      const t0 = w.clock.now()
      const ob = await b.open(target)
      expect(ob.expiresAt).toBe(t0 + 10 * 60_000)
      expect(w.prov.leasesAsked.at(-1)).toBe(600)
      await b.close("cancelled")
    })

    it("a deletion that hangs does not hold the close forever", async () => {
      const w = world()
      const hang = new Promise<never>(() => {})
      const a = createGateAddress({
        ...w.opts,
        buildProvider: creds =>
          cloudflareProvisionedTunnelProvider(creds, {
            fetch: async (url, init) => (init?.method === "DELETE" && url.includes("/v1/tunnels/") ? hang : w.prov.fetch(url, init)),
            spawner: w.sp.spawner,
            healthIntervalMs: 0,
            publicDns: false,
          }),
      })
      await a.open(target)
      let done = false
      const closing = a.close("cancelled").then(() => (done = true))
      await flush()
      expect(done).toBe(false)
      await w.clock.run(21_000)
      await closing
      expect(done).toBe(true)
      expect(a.state()).toMatchObject({ phase: "closed", remote: "pending" })
    })
  })

  describe("second review", () => {
    it("a start that never answers does not wedge the close, and is swept if it ever lands", async () => {
      const w = world()
      let land!: () => void
      const late = new Promise<void>(r => (land = r))
      const a = createGateAddress({
        ...w.opts,
        buildProvider: undefined,
        providerDeps: {
          // ignores its signal: the worst case
          fetch: async (url, init) => {
            if (init?.method === "PUT") await late
            return w.prov.fetch(url, init)
          },
          spawner: w.sp.spawner,
          healthIntervalMs: 0,
          publicDns: false,
        },
      })
      const failed = a.open(target).catch(e => e)
      await flush()
      let done = false
      const closing = a.close("cancelled").then(() => (done = true))
      await flush()
      expect(done).toBe(false)
      await w.clock.run(21_000)
      await closing
      expect(a.state().phase).toBe("closed")
      land()
      await failed
      await flush()
      await a.close("cancelled")
      expect(w.prov.reservations.size).toBe(0)
    })

    it("the old authorization is revoked, and the old deletion aborted, before the next opening asks for anything", async () => {
      const w = world()
      const signals: AbortSignal[] = []
      const a = createGateAddress({
        ...w.opts,
        buildProvider: undefined,
        providerDeps: {
          fetch: async (url, init) => {
            if (init?.method === "DELETE" && url.includes("/v1/tunnels/")) {
              signals.push(init.signal!)
              return new Promise((_r, rej) => init.signal!.addEventListener("abort", () => rej(init.signal!.reason)))
            }
            return w.prov.fetch(url, init)
          },
          spawner: w.sp.spawner,
          healthIntervalMs: 0,
          publicDns: false,
        },
        releaseTimeoutMs: 5_000,
      })
      await a.open(target)
      const closing = a.close("network_lost") // the first deletion hangs: it ends by its timeout
      await flush()
      await w.clock.run(6_000)
      await closing
      expect(a.state().remote).toBe("pending")
      await w.clock.run(16_000) // a retry is now hanging
      expect(signals.length).toBeGreaterThan(1)
      const hanging = signals.at(-1)!
      expect(hanging.aborted).toBe(false)
      w.prov.requests.length = 0
      const reopening = a.open(target)
      await flush()
      expect(hanging.aborted).toBe(true)
      await reopening.catch(() => {})
      const order = w.prov.requests.map(r => `${r.method} ${r.path}`)
      expect(order.indexOf("DELETE /v1/authorizations/current")).toBeGreaterThanOrEqual(0)
      expect(order.indexOf("DELETE /v1/authorizations/current")).toBeLessThan(order.indexOf("POST /v1/authorizations"))
    })

    it("refuses an address that took longer to make than its lease", async () => {
      const w = world()
      let unblock!: () => void
      const gate = new Promise<void>(r => (unblock = r))
      const a = createGateAddress({
        ...w.opts,
        authorize: async () => ({ ...(await w.opts.authorize()), expiresAt: w.clock.now() + 90_000 }),
        buildProvider: creds =>
          cloudflareProvisionedTunnelProvider(creds, {
            fetch: async (url, init) => {
              if (init?.method === "PUT") await gate
              return w.prov.fetch(url, init)
            },
            spawner: w.sp.spawner,
            healthIntervalMs: 0,
            publicDns: false,
          }),
      })
      const opening = a.open(target).catch(e => e)
      await flush()
      w.clock.t += 120_000
      unblock()
      expect(await opening).toBeInstanceOf(Error)
      expect(a.state().phase).toBe("closed")
      expect(w.prov.reservations.size).toBe(0)
    })
  })

  describe("third review", () => {
    it("a start that lands after the wait is swept with the authorization still valid, which is revoked only after", async () => {
      const w = world()
      let land!: () => void
      const late = new Promise<void>(r => (land = r))
      const a = createGateAddress({
        ...w.opts,
        buildProvider: undefined,
        providerDeps: {
          fetch: async (url, init) => {
            if (init?.method === "PUT") await late // ignores its signal
            return w.prov.fetch(url, init)
          },
          spawner: w.sp.spawner,
          healthIntervalMs: 0,
          publicDns: false,
        },
      })
      const failed = a.open(target).catch(e => e)
      await flush()
      const closing = a.close("cancelled")
      await flush()
      await w.clock.run(21_000)
      await closing
      expect(w.revoked).toHaveLength(0) // still valid: the late start has not landed
      land()
      await failed
      await flush()
      expect(w.prov.reservations.size).toBe(0)
      expect(w.revoked).toHaveLength(1)
      const order = w.prov.requests.map(r => `${r.method} ${r.path}`)
      expect(order.indexOf("DELETE /v1/authorizations/current")).toBeGreaterThan(order.lastIndexOf("PUT /v1/tunnels/phone-connect"))
    })
  })

  describe("fourth review", () => {
    /** A fetch that, like the real one, refuses a call whose signal is already aborted. */
    const honoring = (inner: FetchLike, hold?: { put?: Promise<void>; deleteFails?: () => boolean }): FetchLike => async (url, init) => {
      if (init?.signal?.aborted) throw init.signal.reason ?? new Error("aborted")
      if (init?.method === "PUT" && hold?.put) await hold.put
      if (init?.method === "DELETE" && url.includes("/v1/tunnels/") && hold?.deleteFails?.()) throw new TypeError("fetch failed")
      return inner(url, init)
    }

    it("the cleanup after a start that outlasted the wait is sent with a live signal, and sweeps what lands", async () => {
      const w = world()
      let land!: () => void
      const put = new Promise<void>(r => (land = r))
      const a = createGateAddress({
        ...w.opts,
        buildProvider: undefined,
        providerDeps: { fetch: honoring(w.prov.fetch, { put }), spawner: w.sp.spawner, healthIntervalMs: 0, publicDns: false },
      })
      const failed = a.open(target).catch(e => e)
      await flush()
      const closing = a.close("cancelled")
      await flush()
      await w.clock.run(21_000)
      await closing
      // the first deletion reached the service (it was not born aborted)
      expect(w.prov.requests.some(r => r.method === "DELETE" && r.path === "/v1/tunnels/phone-connect")).toBe(true)
      expect(w.revoked).toHaveLength(0)
      land() // the aborted PUT: the real fetch has already given up on it
      await failed
      await flush()
      expect(w.revoked).toHaveLength(1)
      expect(w.prov.reservations.size).toBe(0)
    })

    it("the late start stays tracked through failing retries, and the next opening waits for it", async () => {
      const w = world()
      let land!: () => void
      const put = new Promise<void>(r => (land = r))
      let failDelete = true
      const a = createGateAddress({
        ...w.opts,
        buildProvider: undefined,
        providerDeps: { fetch: async (u, i) => honoring(w.prov.fetch, { put, deleteFails: () => failDelete })(u, i), spawner: w.sp.spawner, healthIntervalMs: 0, publicDns: false },
      })
      const failed = a.open(target).catch(e => e)
      await flush()
      const closing = a.close("cancelled")
      await flush()
      await w.clock.run(21_000)
      await closing
      expect(a.state().remote).toBe("pending")
      await w.clock.run(45_000) // retries keep failing
      const reopening = a.open(target).catch(e => e)
      await flush()
      // nothing of the new opening has been sent while the old cleanup is not over
      expect(w.prov.requests.filter(r => r.method === "POST" && r.path === "/v1/authorizations")).toHaveLength(1)
      failDelete = false
      land()
      await w.clock.run(60_000)
      await failed
      await reopening
      await flush()
      expect(w.revoked.length).toBeGreaterThanOrEqual(1)
      await a.close("cancelled")
      expect(w.prov.reservations.size).toBe(0)
    })

    it("the revocation of an old authorization happens once", async () => {
      const w = world()
      const a = createGateAddress(w.opts)
      await a.open(target)
      await a.close("success")
      expect(w.revoked).toHaveLength(1)
      expect(w.prov.requests.filter(r => r.path === "/v1/authorizations/current")).toHaveLength(1)
    })

    it("the connector stays on TCP whatever the provider deps say", async () => {
      const w = world()
      const a = createGateAddress({ ...w.opts, buildProvider: undefined, providerDeps: { ...w.opts.providerDeps!, protocol: "quic" } })
      await a.open(target)
      expect(w.sp.requests[0]!.args).toContain("http2")
      expect(w.sp.requests[0]!.args).not.toContain("quic")
      await a.close("cancelled")
    })
  })
})
