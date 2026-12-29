/**
 * The life cycle of the door's address, one interleaving per test. The rows are the ones of the lifecycle table of
 * the pull request; A is the earlier opening, B the later one. Everything runs on a manual clock, a fake connector
 * and a network whose calls are let through by hand.
 */
import { request } from "node:http"
import { afterEach, describe, expect, it, vi } from "vitest"

import { cloudflareProvisionedTunnelProvider } from "../../../remote-providers/cloudflare-provisioned.js"
import type { TunnelHealth } from "../../../remote-providers/types.js"
import { createGateAddress, GateOpenAbortedError, GATE_LEASE_MS, type CloseReason, type GateAddressOptions } from "../address.js"
import { createPhoneConnectGate, type PhoneConnectGate } from "../gate.js"
import type { GateListener } from "../listener.js"
import { exchangeProvisioningAuthorization, revokeProvisioningAuthorization, type ProvisioningAuthorization } from "../provisioning.js"
import { FakeProvisioner, ROOT, signFor } from "./fake-provisioner.js"
import { fakeSpawner, flush, ManualClock, settled, Wire } from "./support.js"

/** Every port the doors opened, and whether it is closed. */
const ports: Array<{ port: number; closed: boolean }> = []
vi.mock("../listener.js", async importOriginal => {
  const real = await importOriginal<typeof import("../listener.js")>()
  return {
    ...real,
    startGateListener: async (o: Parameters<typeof real.startGateListener>[0]): Promise<GateListener> => {
      const l = await real.startGateListener(o)
      const seen = { port: l.port, closed: false }
      ports.push(seen)
      return { ...l, close: () => l.close().then(() => void (seen.closed = true)) }
    },
  }
})

const PROVISIONER = "https://provisioner.example.test"
const portA = { host: "127.0.0.1", port: 51_234 }
const portB = { host: "127.0.0.1", port: 51_999 }
/** Past one step of a release (20 s), short of the next attempt (15 s later). */
const STEP = 21_000
const RETRY = 16_000

function world(o: { stubborn?: boolean } = {}) {
  const clock = new ManualClock()
  const prov = new FakeProvisioner(() => clock.t)
  prov.revokeFrees = false // the client is on its own: nothing below leans on the service cleaning up
  const wire = new Wire(prov)
  const sp = fakeSpawner(o)
  const events: Array<{ type: string; reason?: CloseReason }> = []
  const closings: CloseReason[] = []
  let n = 0
  const opts: GateAddressOptions = {
    provisionerUrl: PROVISIONER,
    root: ROOT,
    daemonPorts: [4891],
    workspace: "/tmp/pc-test",
    clock,
    authorize: () =>
      exchangeProvisioningAuthorization({
        provisionerUrl: PROVISIONER,
        botId: "bot-1",
        installationId: "inst-A",
        openingId: `o${++n}`,
        proof: prov.proofFor("bot-1", "inst-A"),
        sign: signFor("inst-A"),
        fetch: wire.fetch,
        now: () => prov.now,
      }),
    revoke: a => revokeProvisioningAuthorization(PROVISIONER, a, wire.fetch),
    onClosing: r => closings.push(r),
    onEvent: e => events.push(e),
    providerDeps: { fetch: wire.fetch, spawner: sp.spawner, healthIntervalMs: 0, publicDns: false, probeFetch: prov.fetch },
  }
  const types = (): string[] => events.map(e => e.type)
  return { clock, prov, wire, sp, events, types, closings, opts }
}

/** The result of an opening, value or error, without an unhandled rejection. */
const outcome = <T>(p: Promise<T>): Promise<T | Error> => p.catch((e: unknown) => e as Error)

const gates: PhoneConnectGate[] = []
afterEach(async () => {
  await Promise.all(gates.splice(0).map(g => g.close("shutdown")))
  ports.length = 0
})
function door(w: ReturnType<typeof world>, over: Partial<GateAddressOptions> = {}): PhoneConnectGate {
  const { onClosing: _unused, ...rest } = { ...w.opts, ...over }
  const g = createPhoneConnectGate(rest)
  gates.push(g)
  return g
}
/** Waits for real I/O (the door's port), not for the clock. */
async function until(ok: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !ok(); i++) await new Promise(r => setTimeout(r, 5))
  expect(ok()).toBe(true)
}
function status(port: number, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, headers: { host }, setHost: false }, res => {
      res.resume()
      res.on("end", () => resolve(res.statusCode!))
    })
    req.on("error", reject)
    req.end()
  })
}

describe("life cycle of the address", () => {
  it("1. a deletion of A still to be retried: A is deleted and revoked before B asks for anything", async () => {
    const w = world()
    const a = createGateAddress(w.opts)
    await a.open(portA)
    w.wire.fail.add("DELETE")
    await a.close("network_lost")
    expect(a.state()).toMatchObject({ phase: "closed", remote: "pending" })
    w.wire.fail.clear()
    const b = await a.open(portB)
    expect(w.wire.order()).toBe("POST PUT:A DELETE:A DELETE:A REVOKE:A POST PUT:B")
    expect(w.types()).toEqual(["opened", "release_pending", "closed", "released", "opened"])
    await w.clock.run(60_000)
    expect(a.state()).toEqual({ phase: "open", operationId: b.operationId, publicUrl: b.publicUrl, expiresAt: b.expiresAt })
    expect(w.prov.reservations.get("inst-A")?.service).toBe("http://127.0.0.1:51999")
  })

  it("2. a deletion of A that hangs: B is refused, and sends nothing", async () => {
    const w = world()
    const a = createGateAddress(w.opts)
    await a.open(portA)
    w.wire.hold.add("DELETE")
    const closing = a.close("cancelled")
    const b = outcome(a.open(portB))
    await flush()
    await w.clock.run(STEP)
    await closing
    await w.clock.run(STEP)
    expect(await b).toMatchObject({ message: expect.stringMatching(/try again/) })
    expect(w.wire.count("POST")).toBe(1)
    expect(w.wire.count("PUT")).toBe(1)
    expect(a.state()).toMatchObject({ phase: "closed", remote: "pending" })
    // the refusal did not end the release
    w.wire.hold.clear()
    await w.clock.run(RETRY)
    expect(a.state()).toEqual({ phase: "closed", remote: "released" })
    await expect(a.open(portB)).resolves.toBeDefined()
  })

  it("3. a close, then the PUT answers in time: PUT, deletion, revocation", async () => {
    const w = world()
    w.wire.hold.add("PUT")
    const a = createGateAddress(w.opts)
    const opening = outcome(a.open(portA))
    await flush()
    const closing = a.close("cancelled")
    expect(await settled(opening)).toBe(true) // the opening is told at once
    expect(await opening).toBeInstanceOf(GateOpenAbortedError)
    expect(w.wire.count("DELETE")).toBe(0) // the deletion waits for the start: it must be the last word
    w.wire.land("PUT")
    await closing
    expect(w.wire.order()).toBe("POST PUT:A DELETE:A REVOKE:A")
    expect(w.sp.procs).toHaveLength(0)
    expect(w.prov.reservations.size).toBe(0)
    expect(a.state()).toEqual({ phase: "closed", remote: "released" })
  })

  it("4. a close, and the PUT outlasts the wait: the deletion is sent with a live signal, then again", async () => {
    const w = world()
    w.wire.hold.add("PUT")
    const a = createGateAddress(w.opts)
    void outcome(a.open(portA))
    await flush()
    const closing = a.close("cancelled")
    await flush()
    await w.clock.run(STEP)
    await closing
    expect(w.wire.order()).toBe("POST PUT:A DELETE:A")
    expect(w.wire.sent.some(c => c.bornAborted)).toBe(false)
    expect(a.state()).toEqual({ phase: "closed", remote: "pending" })
    await w.clock.run(RETRY)
    expect(w.wire.order()).toBe("POST PUT:A DELETE:A DELETE:A REVOKE:A")
    expect(a.state()).toEqual({ phase: "closed", remote: "released" })
  })

  it("5. as 4 with failing deletions, a new opening, then the PUT lands: deleted before revoked, B refused", async () => {
    const w = world()
    w.wire.hold.add("PUT")
    w.wire.onAbort = "ignore"
    w.wire.fail.add("DELETE")
    const a = createGateAddress(w.opts)
    void outcome(a.open(portA))
    await flush()
    const closing = a.close("cancelled")
    await flush()
    await w.clock.run(STEP)
    await closing
    const b = outcome(a.open(portB))
    await flush()
    await w.clock.run(STEP)
    expect(await b).toMatchObject({ message: expect.stringMatching(/try again/) })
    expect(w.wire.count("POST")).toBe(1)
    expect(w.wire.count("REVOKE")).toBe(0)
    w.wire.land("PUT") // the reservation of A appears now
    w.wire.fail.clear()
    await flush()
    expect(w.prov.reservations.size).toBe(1)
    await w.clock.run(3 * RETRY)
    expect(w.wire.order()).toMatch(/DELETE:A REVOKE:A$/)
    expect(w.wire.count("REVOKE")).toBe(1)
    expect(w.wire.sent.some(c => c.bornAborted)).toBe(false)
    expect(w.prov.reservations.size).toBe(0)
    expect(a.state()).toEqual({ phase: "closed", remote: "released" })
  })

  it("6. as 5 until the lease ends: abandoned, revoked once, and the door can open again", async () => {
    const w = world()
    w.wire.hold.add("PUT")
    w.wire.onAbort = "ignore"
    w.wire.fail.add("DELETE")
    const a = createGateAddress(w.opts)
    void outcome(a.open(portA))
    await flush()
    const closing = a.close("cancelled")
    await flush()
    await w.clock.run(STEP)
    await closing
    await w.clock.run(GATE_LEASE_MS)
    expect(a.state()).toEqual({ phase: "closed", remote: "abandoned" })
    expect(w.types()).toEqual(["release_pending", "closed", "release_abandoned"])
    expect(w.wire.count("REVOKE")).toBe(1)
    w.wire.hold.clear()
    await a.open(portB)
    w.wire.land("PUT") // the PUT of A, at last: its authorization is revoked
    await flush()
    expect(w.prov.reservations.get("inst-A")?.service).toBe("http://127.0.0.1:51999")
    expect(w.wire.count("REVOKE")).toBe(1)
  })

  it("7. a late PUT that ignores its signal never overwrites the reservation of B", async () => {
    const w = world()
    w.wire.hold.add("PUT")
    w.wire.onAbort = "ignore"
    const a = createGateAddress(w.opts)
    void outcome(a.open(portA))
    await flush()
    const closing = a.close("cancelled")
    await flush()
    await w.clock.run(STEP)
    await closing
    expect(await outcome(a.open(portB))).toBeInstanceOf(Error)
    expect(w.wire.count("PUT")).toBe(1)
    w.wire.hold.clear()
    w.wire.land("PUT")
    await flush()
    await w.clock.run(2 * RETRY)
    await a.open(portB)
    await w.clock.run(60_000)
    expect(w.prov.reservations.get("inst-A")?.service).toBe("http://127.0.0.1:51999")
    expect(w.wire.order()).toMatch(/DELETE:A REVOKE:A POST PUT:B$/)
  })

  it("8. a close while the authorization is asked for: the next gesture opens a new door", async () => {
    const w = world()
    let give!: (a: ProvisioningAuthorization) => void
    let first = true
    const a = createGateAddress({ ...w.opts, authorize: () => (first ? ((first = false), new Promise(r => (give = r))) : w.opts.authorize()) })
    const old = outcome(a.open(portA))
    await flush()
    await a.close("cancelled")
    expect(await old).toBeInstanceOf(GateOpenAbortedError)
    const b = a.open(portB)
    expect(await settled(b)).toBe(true)
    // the first authorization arrives after all: revoked, never used
    give({ token: "pca_late", expiresAt: w.clock.now() + GATE_LEASE_MS })
    await flush()
    expect(w.wire.sent.filter(c => c.token === "pca_late").map(c => c.kind)).toEqual(["REVOKE"])
    expect(a.isCurrent((await b).operationId)).toBe(true)
  })

  it("9. an authorization that never comes does not hold the close of the door", async () => {
    const w = world()
    let asked = false
    const g = door(w, { authorize: () => ((asked = true), new Promise(() => {})) })
    const opening = outcome(g.open())
    await until(() => asked)
    await g.close("cancelled")
    expect(await opening).toBeInstanceOf(Error)
    expect(ports).toEqual([{ port: expect.any(Number), closed: true }])
  })

  it("10. a connector that never exits does not hold the close, and its reservation is deleted", async () => {
    const w = world({ stubborn: true })
    const a = createGateAddress(w.opts)
    await a.open(portA)
    const closing = a.close("cancelled")
    await flush()
    await w.clock.run(STEP)
    expect(await settled(closing)).toBe(true)
    expect(w.sp.procs[0]!.killed).toBe(true)
    expect(w.wire.order()).toBe("POST PUT:A DELETE:A REVOKE:A")
    expect(a.state()).toEqual({ phase: "closed", remote: "released" })
  })

  it("11. a deletion of A to be retried, and B refused by the service: A is deleted all the same", async () => {
    const w = world()
    let refuse = false
    const a = createGateAddress({ ...w.opts, authorize: () => (refuse ? Promise.reject(new Error("proof refused")) : w.opts.authorize()) })
    await a.open(portA)
    w.wire.fail.add("DELETE")
    await a.close("cancelled")
    w.wire.fail.clear()
    refuse = true
    await expect(a.open(portB)).rejects.toThrow(/proof refused/)
    await w.clock.run(60_000)
    expect(w.prov.reservations.size).toBe(0)
    expect(w.wire.order()).toBe("POST PUT:A DELETE:A DELETE:A REVOKE:A")
  })

  it("12. a pause of ten minutes during the opening closes the door", async () => {
    const w = world()
    w.wire.hold.add("PUT")
    const a = createGateAddress(w.opts)
    const opening = outcome(a.open(portA))
    await flush()
    await w.clock.jump(10 * 60_000)
    w.wire.land("PUT")
    expect(await opening).toBeInstanceOf(Error)
    await flush()
    expect(w.events.at(-1)).toEqual({ type: "closed", reason: "wake" })
    expect(w.sp.procs).toHaveLength(0)
    expect(w.prov.reservations.size).toBe(0)
  })

  it("13. past the end of the lease the operation is over, even if no timer has run yet", async () => {
    const w = world()
    const a = createGateAddress(w.opts)
    const o = await a.open(portA)
    w.clock.t = o.expiresAt
    expect(a.isCurrent(o.operationId)).toBe(false)
    const b = await a.open(portB) // and a gesture opens a new one
    expect(b.operationId).not.toBe(o.operationId)
    expect(w.events.filter(e => e.type === "closed")).toHaveLength(1)
  })

  it("14. a close during the preflight: no PUT", async () => {
    const w = world()
    let checked!: (ok: boolean) => void
    const { spawner: _none, ...deps } = w.opts.providerDeps!
    const a = createGateAddress({ ...w.opts, providerDeps: { ...deps, checkBinary: () => new Promise(r => (checked = r)) } })
    const opening = outcome(a.open(portA))
    await flush()
    const closing = a.close("cancelled")
    await flush()
    checked(true)
    await closing
    expect(await opening).toBeInstanceOf(GateOpenAbortedError)
    expect(w.wire.count("PUT")).toBe(0)
    expect(w.wire.count("REVOKE")).toBe(1)
  })

  it("15. a close while B waits for A: B never asks for an authorization", async () => {
    const w = world()
    const a = createGateAddress(w.opts)
    await a.open(portA)
    w.wire.hold.add("DELETE")
    const closingA = a.close("cancelled")
    const b = outcome(a.open(portB))
    await flush()
    const closingB = a.close("withdrawn")
    expect(await b).toBeInstanceOf(GateOpenAbortedError)
    w.wire.hold.clear()
    w.wire.land("DELETE")
    await Promise.all([closingA, closingB])
    await w.clock.run(60_000)
    expect(w.wire.order()).toBe("POST PUT:A DELETE:A REVOKE:A")
    expect(a.state()).toEqual({ phase: "closed", remote: "released" })
  })

  it("16. open, close, open, close: everything is closed", async () => {
    const w = world()
    const a = createGateAddress(w.opts)
    const all = [outcome(a.open(portA)), a.close("cancelled"), outcome(a.open(portB)), a.close("withdrawn")]
    await Promise.all(all)
    expect(a.state().phase).toBe("closed")
    expect(w.events).toEqual([
      { type: "closed", reason: "cancelled" },
      { type: "closed", reason: "withdrawn" },
    ])
    expect(w.sp.procs.every(p => p.killed)).toBe(true)
    expect(w.prov.reservations.size).toBe(0)
    expect(w.wire.count("REVOKE")).toBe(w.wire.count("POST"))
  })

  it("17. a gesture during a slow close: a whole new door, never a tunnel without its port", async () => {
    const w = world()
    const g = door(w)
    const o = await g.open()
    w.wire.hold.add("DELETE")
    const closing = g.close("network_lost")
    const second = g.open()
    await until(() => ports.length === 2)
    expect(w.wire.count("PUT")).toBe(1)
    w.wire.hold.clear()
    w.wire.land("DELETE")
    await closing
    const b = await second
    expect(b.operationId).not.toBe(o.operationId)
    expect(ports.map(p => p.closed)).toEqual([true, false])
    const target = Number(new URL(w.prov.reservations.get("inst-A")!.service!).port)
    expect(target).toBe(ports[1]!.port)
    expect(await status(target, new URL(b.publicUrl).host)).toBe(200)
  })

  it("18. a close while the port is being opened, then a gesture: that port is closed, the door is new", async () => {
    const w = world()
    const g = door(w)
    const first = outcome(g.open())
    const closing = g.close("cancelled")
    const second = g.open()
    await closing
    expect(ports[0]!.closed).toBe(true)
    expect(await first).toBeInstanceOf(Error)
    const b = await second
    expect(ports.map(p => p.closed)).toEqual([true, false])
    expect(w.wire.count("PUT")).toBe(1)
    expect(await status(ports[1]!.port, new URL(b.publicUrl).host)).toBe(200)
  })

  it("19. the end of the lease, a lost network and a close together: one release, one closed", async () => {
    const w = world()
    let health!: (h: TunnelHealth) => void
    const a = createGateAddress({
      ...w.opts,
      buildProvider: creds => {
        const p = cloudflareProvisionedTunnelProvider(creds, w.opts.providerDeps)
        const start = p.start.bind(p)
        p.start = o => ((health = o.onHealth!), start(o))
        return p
      },
    })
    await a.open(portA)
    await w.clock.run(GATE_LEASE_MS - 60_000)
    health({ state: "error", checkedAt: "now" })
    const running = w.clock.run(60_000) // the loss and the end of the lease fall due at the same instant
    await running
    await Promise.all([a.close("cancelled"), a.close("success")])
    expect(w.wire.order()).toBe("POST PUT:A DELETE:A REVOKE:A")
    expect(w.types()).toEqual(["opened", "released", "closed"])
    expect(w.closings).toHaveLength(1)
    expect(w.events.at(-1)!.reason).toBe(w.closings[0]) // the first reason, everywhere
  })

  it("20. onClosing may call close or open: nothing blocks", async () => {
    const w = world()
    let again: Promise<unknown> | undefined
    const a = createGateAddress({
      ...w.opts,
      onClosing: r => {
        w.closings.push(r)
        void a.close("shutdown")
        if (r === "success") again = a.open(portB)
      },
    })
    const o = await a.open(portA)
    await a.close("success")
    await again
    expect(w.closings).toEqual(["success"])
    expect(w.types()).toEqual(["opened", "released", "closed", "opened"])
    expect(a.state().operationId).not.toBe(o.operationId)
    await a.close("cancelled")
    expect(w.closings).toEqual(["success", "cancelled"])
    expect(a.state()).toEqual({ phase: "closed", remote: "released" })
  })

  it("21. a start longer than the lease: refused, and what it reserved is deleted", async () => {
    const w = world()
    w.wire.hold.add("PUT")
    const a = createGateAddress({
      ...w.opts,
      requestTimeoutMs: 10 * 60_000,
      authorize: async () => ({ ...(await w.opts.authorize()), expiresAt: w.clock.now() + 90_000 }),
    })
    const opening = outcome(a.open(portA))
    await flush()
    await w.clock.run(91_000)
    w.wire.land("PUT")
    expect(await opening).toBeInstanceOf(Error)
    await flush()
    expect(a.state().phase).toBe("closed")
    expect(w.wire.order()).toBe("POST PUT:A DELETE:A REVOKE:A")
    expect(w.prov.reservations.size).toBe(0)
    expect(w.types()).not.toContain("opened")
  })

  it("22. a revocation that hangs, or fails, does not hold the close", async () => {
    for (const how of ["hold", "fail"] as const) {
      const w = world()
      const a = createGateAddress(w.opts)
      await a.open(portA)
      w.wire[how].add("REVOKE")
      const closing = a.close("cancelled")
      await flush()
      await w.clock.run(STEP)
      expect(await settled(closing), how).toBe(true)
      expect(a.state(), how).toEqual({ phase: "closed", remote: "released" })
      expect(w.prov.reservations.size, how).toBe(0)
    }
  })
})

describe("bounds of the life cycle", () => {
  it("a PUT the service never answers fails the opening, and is swept twice", async () => {
    const w = world()
    w.wire.hold.add("PUT")
    const a = createGateAddress(w.opts)
    const opening = outcome(a.open(portA))
    await flush()
    await w.clock.run(31_000)
    expect(await opening).toBeInstanceOf(Error)
    expect(a.state()).toEqual({ phase: "closed", remote: "pending" })
    await w.clock.run(RETRY)
    expect(w.wire.order()).toBe("POST PUT:A DELETE:A DELETE:A REVOKE:A")
    expect(a.state().remote).toBe("released")
  })

  it("an authorization that never comes fails the opening", async () => {
    const w = world()
    const a = createGateAddress({ ...w.opts, authorize: () => new Promise(() => {}) })
    const opening = outcome(a.open(portA))
    await flush()
    await w.clock.run(31_000)
    expect(await opening).toMatchObject({ message: expect.stringMatching(/in time/) })
    expect(a.state()).toEqual({ phase: "closed" })
  })

  it("after a call that got no answer, the door waits for the revocation to be confirmed, or for the authorization to end", async () => {
    for (const [how, confirmed] of [["fail", true], ["fail", false], ["hold", true], ["hold", false]] as const) {
      const w = world()
      const a = createGateAddress(w.opts)
      await a.open(portA)
      w.wire[how].add("DELETE")
      w.wire.fail.add("REVOKE")
      const closing = a.close("cancelled")
      await flush()
      if (how === "hold") await w.clock.run(STEP)
      await closing
      w.wire[how].delete("DELETE")
      expect(await outcome(a.open(portB))).toBeInstanceOf(Error) // deleted, but the first call could still land
      const deletions = w.wire.count("DELETE")
      if (confirmed) w.wire.fail.clear()
      else await w.clock.run(36 * 60_000)
      await a.open(portB)
      expect(w.wire.count("DELETE")).toBe(deletions) // a confirmed deletion is not sent again
      expect(w.types().filter(t => t === "released")).toHaveLength(1)
    }
  })

  it("a close during the wait for public DNS does not wait for DNS", async () => {
    const w = world()
    let asked = 0
    const publicDns = {
      resolve: async () => (asked++, { kind: "no-answer" as const }),
      pinnedFetch: () => w.prov.fetch,
      systemLookup: async () => [],
    }
    const a = createGateAddress({ ...w.opts, providerDeps: { ...w.opts.providerDeps!, publicDns } })
    const opening = outcome(a.open(portA))
    await flush()
    expect(asked).toBe(1)
    await a.close("cancelled")
    expect(await opening).toBeInstanceOf(GateOpenAbortedError)
    expect(w.wire.order()).toBe("POST PUT:A DELETE:A REVOKE:A")
    expect(w.sp.procs).toHaveLength(0)
  })

  it("a gesture past the lease, with an onClosing that opens too, makes one operation", async () => {
    const w = world()
    let again: Promise<unknown> | undefined
    const a = createGateAddress({ ...w.opts, onClosing: () => void (again ??= a.open(portB)) })
    const o = await a.open(portA)
    w.clock.t = o.expiresAt
    const b = await a.open(portB)
    expect(await again).toBe(b)
    expect(w.wire.count("PUT")).toBe(2)
    expect(a.isCurrent(b.operationId)).toBe(true)
  })

  it("hooks that throw do not hold the close", async () => {
    const w = world()
    const boom = (): never => {
      throw new Error("boom")
    }
    const a = createGateAddress({
      ...w.opts,
      onClosing: boom,
      onEvent: boom,
      revoke: boom,
      buildProvider: creds => Object.assign(cloudflareProvisionedTunnelProvider(creds, w.opts.providerDeps), { stop: boom }),
    })
    await a.open(portA)
    await a.close("cancelled")
    expect(a.state()).toEqual({ phase: "closed", remote: "released" })
  })
})
