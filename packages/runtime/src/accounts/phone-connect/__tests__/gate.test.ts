import { readdirSync, readFileSync } from "node:fs"
import { createServer, request } from "node:http"
import type { AddressInfo } from "node:net"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, it } from "vitest"

import { createPhoneConnectGate, type PhoneConnectGate } from "../gate.js"
import { exchangeProvisioningAuthorization, revokeProvisioningAuthorization } from "../provisioning.js"
import { FakeProvisioner, ROOT, signFor } from "./fake-provisioner.js"
import { fakeSpawner, flush, ManualClock } from "./support.js"

const PROVISIONER = "https://provisioner.example.test"
const BOT = "bot-1"
const INST = "inst-A"

const gates: PhoneConnectGate[] = []
afterEach(async () => {
  for (const g of gates.splice(0)) await g.close("shutdown")
})

function setup(daemonPorts: number[] = []) {
  const clock = new ManualClock()
  const prov = new FakeProvisioner(() => clock.t)
  const sp = fakeSpawner()
  const events: unknown[] = []
  let n = 0
  const gate = createPhoneConnectGate({
    provisionerUrl: PROVISIONER,
    root: ROOT,
    daemonPorts,
    workspace: "/tmp/pc-test",
    clock,
    authorize: () =>
      exchangeProvisioningAuthorization({
        provisionerUrl: PROVISIONER,
        botId: BOT,
        installationId: INST,
        openingId: `o${++n}`,
        proof: prov.proofFor(BOT, INST),
        sign: signFor(INST),
        fetch: prov.fetch,
        now: () => prov.now,
      }),
    revoke: a => revokeProvisioningAuthorization(PROVISIONER, a, prov.fetch),
    onEvent: e => events.push(e),
    providerDeps: { fetch: prov.fetch, spawner: sp.spawner, healthIntervalMs: 0, publicDns: false },
  })
  gates.push(gate)
  return { gate, clock, prov, sp, events }
}

/** The request the edge would forward: a loopback connection to the door's port, with the public host. */
function viaEdge(port: number, host: string, path = "/", method = "GET"): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, method, headers: { host }, setHost: false }, res => {
      res.resume()
      res.on("end", () => resolve(res.statusCode!))
    })
    req.on("error", reject)
    req.end()
  })
}

/** The port the connector was told to forward to. */
const doorPort = (sp: ReturnType<typeof fakeSpawner>, prov: FakeProvisioner): number =>
  Number(new URL(prov.reservations.get(INST)!.service!).port)

describe("phone-connect door", () => {
  it("is closed until the gesture: no port, no tunnel, no request", async () => {
    const { gate, prov, sp } = setup()
    await flush()
    expect(gate.state()).toEqual({ phase: "closed" })
    expect(prov.requests).toHaveLength(0)
    expect(sp.procs).toHaveLength(0)
  })

  it("opens on the gesture: the public host gets the page, nothing else does", async () => {
    const { gate, prov, sp } = setup()
    const o = await gate.open()
    const host = new URL(o.publicUrl).host
    const port = doorPort(sp, prov)
    expect(o.resumeMarker).toMatch(/^T-/)
    expect(await viaEdge(port, host)).toBe(200)
    expect(await viaEdge(port, "127.0.0.1")).toBe(404)
    expect(await viaEdge(port, `d0.${ROOT}`)).toBe(404) // another host of the same domain
    for (const path of ["/mcp", "/health", "/auth/logins", "/sessions"]) expect(await viaEdge(port, host, path)).toBe(404)
  })

  it("never lets the public address reach a daemon that takes calls without a token", async () => {
    let hits = 0
    const daemon = createServer((_q, r) => {
      hits++
      r.end("{}")
    })
    await new Promise<void>(r => daemon.listen(0, "127.0.0.1", r))
    try {
      const { gate, prov, sp } = setup([(daemon.address() as AddressInfo).port])
      const o = await gate.open()
      const host = new URL(o.publicUrl).host
      for (const path of ["/", "/mcp", "/health", "/auth/logins", "/tools", "/v1/tunnels"]) {
        await viaEdge(doorPort(sp, prov), host, path)
        await viaEdge(doorPort(sp, prov), host, path, "POST")
      }
      expect(hits).toBe(0)
    } finally {
      await new Promise<void>(r => daemon.close(() => r()))
    }
  })

  it("closes the port with the tunnel, on success", async () => {
    const { gate, prov, sp } = setup()
    const o = await gate.open()
    const port = doorPort(sp, prov)
    await gate.close("success")
    await expect(viaEdge(port, new URL(o.publicUrl).host)).rejects.toMatchObject({ code: "ECONNREFUSED" })
    expect(prov.reservations.size).toBe(0)
    expect(sp.procs.every(p => p.killed)).toBe(true)
    expect(gate.state().phase).toBe("closed")
  })

  it("closes port and tunnel after 30 minutes", async () => {
    const { gate, clock, prov, sp } = setup()
    const o = await gate.open()
    const port = doorPort(sp, prov)
    await clock.run(30 * 60_000 + 1_000)
    await expect(viaEdge(port, new URL(o.publicUrl).host)).rejects.toMatchObject({ code: "ECONNREFUSED" })
    expect(gate.state().phase).toBe("closed")
  })

  it("after a pause, comes back closed: port, tunnel and operation", async () => {
    const { gate, clock, prov, sp } = setup()
    const o = await gate.open()
    const port = doorPort(sp, prov)
    await clock.jump(15 * 60_000)
    await flush()
    await expect(viaEdge(port, new URL(o.publicUrl).host)).rejects.toMatchObject({ code: "ECONNREFUSED" })
    expect(gate.state().phase).toBe("closed")
    expect(prov.reservations.size).toBe(0)
    // the next gesture makes a new address, port and operation
    const again = await gate.open()
    expect(again.operationId).not.toBe(o.operationId)
    expect(await viaEdge(doorPort(sp, prov), new URL(again.publicUrl).host)).toBe(200)
  })

  it("two gestures at once make one door; a close in between leaves nothing open", async () => {
    const { gate, prov, sp } = setup()
    const [a, b] = await Promise.all([gate.open(), gate.open()])
    expect(b).toBe(a)
    expect(sp.procs).toHaveLength(1)
    await gate.close("cancelled")
    const racing = gate.open().catch(e => e)
    await flush(1)
    await gate.close("withdrawn")
    await racing
    await flush()
    expect(gate.state().phase).toBe("closed")
    expect(prov.reservations.size).toBe(0)
    expect(sp.procs.every(p => p.killed)).toBe(true)
  })

  it("a close that lands while the port is being opened leaves nothing open", async () => {
    const { gate, prov, sp } = setup()
    const opening = gate.open().catch(e => e)
    await gate.close("cancelled") // before the listener is up
    expect(await opening).toBeInstanceOf(Error)
    await flush()
    expect(gate.state().phase).toBe("closed")
    expect(prov.requests).toHaveLength(0)
    expect(sp.procs).toHaveLength(0)
  })

  it("a reopening right after a close that landed during the start gets a new door, not the old failure", async () => {
    const { gate, prov, sp } = setup()
    const first = gate.open().catch(e => e)
    const closing = gate.close("cancelled")
    const second = gate.open()
    await closing
    expect(await first).toBeInstanceOf(Error)
    const o = await second
    expect(await viaEdge(doorPort(sp, prov), new URL(o.publicUrl).host)).toBe(200)
  })

  it("open, close, open, close leaves nothing open; an open during a slow close waits for it", async () => {
    const { gate, prov, sp } = setup()
    const first = gate.open().catch(e => e)
    const c1 = gate.close("cancelled")
    const second = gate.open().catch(e => e)
    const c2 = gate.close("cancelled")
    await Promise.all([first, c1, second, c2])
    await flush()
    expect(gate.state().phase).toBe("closed")
    expect(prov.reservations.size).toBe(0)
    expect(sp.procs.every(p => p.killed)).toBe(true)

    const o = await gate.open()
    prov.offline = true
    const closing = gate.close("network_lost")
    const during = gate.open().catch(e => e)
    await flush()
    prov.offline = false
    await closing
    const r = await during
    // either it opened a whole new door after the close, or it failed: never a tunnel without its port
    if (!(r instanceof Error)) {
      expect(r.operationId).not.toBe(o.operationId)
      expect(await viaEdge(doorPort(sp, prov), new URL(r.publicUrl).host)).toBe(200)
    }
    await gate.close("cancelled")
    await flush()
    expect(gate.state().phase).toBe("closed")
  })

  it("close resolves only once the port is down", async () => {
    const { gate, prov, sp } = setup()
    const o = await gate.open()
    const port = doorPort(sp, prov)
    await gate.close("withdrawn")
    await expect(viaEdge(port, new URL(o.publicUrl).host)).rejects.toMatchObject({ code: "ECONNREFUSED" })
  })

  it("keeps no authorization, connector token or full link in what it reports", async () => {
    const { gate, events } = setup()
    const logged: string[] = []
    const { log, warn, error } = console
    console.log = console.warn = console.error = (...a: unknown[]) => void logged.push(a.map(String).join(" "))
    try {
      await gate.open()
      await gate.close("success")
    } finally {
      Object.assign(console, { log, warn, error })
    }
    const all = JSON.stringify(events) + logged.join("\n")
    expect(all).not.toMatch(/pca_|connector-secret|proof-|claude\.ai|chatgpt\.com/)
    expect(events.every(e => Object.keys(e as object).every(k => k === "type" || k === "reason"))).toBe(true)
  })
})

describe("phone-connect sources", () => {
  const dir = join(dirname(fileURLToPath(import.meta.url)), "..")
  const sources = readdirSync(dir).filter(f => f.endsWith(".ts")).map(f => ({ f, text: readFileSync(join(dir, f), "utf8") }))

  it("hold no administration secret and never name a quick tunnel host as a target", () => {
    for (const { f, text } of sources) {
      expect(text, f).not.toMatch(/CLOUDFLARE_API_TOKEN|CF_API_TOKEN|api_token|sk-[A-Za-z0-9]{16,}|BEGIN (RSA |EC )?PRIVATE KEY/)
      // The only mention of the quick host is the refusal of it.
      for (const line of text.split("\n").filter(l => /trycloudflare/i.test(l))) {
        expect(line, `${f}: ${line}`).toMatch(/never|refus|\.endsWith|=== "trycloudflare|false|\*\s|\/\/|Never/i)
      }
      expect(text, f).not.toMatch(/quickTunnelProvider|cloudflare-quick/)
    }
  })
})
