/** The points of the security review: the end of an opening, orphans, redirects, the target the service really uses. */
import { spawn, type ChildProcess } from "node:child_process"
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { createServer, request, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"

import type { ProcessSpawner } from "../../../remote-providers/process-supervisor.js"
import { makeCloudflaredSpawner } from "../../../remote-providers/cloudflared-runner.js"
import { isPidAlive } from "../../../tunnels/process-identity.js"
import { createGateAddress, type GateAddress, type GateAddressOptions } from "../address.js"
import { connectorRecordPath } from "../connector-record.js"
import { createPhoneConnectGate, type PhoneConnectGate } from "../gate.js"
import { exchangeProvisioningAuthorization, revokeProvisioningAuthorization } from "../provisioning.js"
import { FakeProvisioner, ROOT, signFor } from "./fake-provisioner.js"
import { fakeSpawner, flush, ManualClock } from "./support.js"

/**
 * Why a record was not written, by workspace, for the failure message. In CI, a run now and then finds none for
 * a connector that was started, and the reason is gone by the time the test looks.
 */
const notRecorded = vi.hoisted(() => new Map<string, string>())
vi.mock("../connector-record.js", async importOriginal => {
  const real = await importOriginal<typeof import("../connector-record.js")>()
  const look = (pid: number | null): string => {
    if (pid === null) return "no pid"
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8")
      return `state ${stat.slice(stat.lastIndexOf(")") + 2)[0]}, command line of ${readFileSync(`/proc/${pid}/cmdline`).length} bytes`
    } catch (err) {
      return `/proc not readable (${(err as NodeJS.ErrnoException).code})`
    }
  }
  const recordConnector: typeof real.recordConnector = (workspace, proc) => {
    const outcome = real.recordConnector(workspace, proc)
    if (outcome !== "recorded") notRecorded.set(workspace, `${outcome}; just after, connector: ${look(proc.pid)}; daemon: ${look(process.pid)}`)
    return outcome
  }
  return { ...real, recordConnector }
})
const expectRecord = (workspace: string): void =>
  expect(existsSync(connectorRecordPath(workspace)), `no connector record: ${notRecorded.get(workspace) ?? "it was written, then removed"}`).toBe(true)

const PROVISIONER = "https://provisioner.example.test"
const target = { host: "127.0.0.1", port: 51_234 }

const gates: PhoneConnectGate[] = []
const servers: Server[] = []
const children: ChildProcess[] = []
const addresses: GateAddress[] = []
afterEach(async () => {
  for (const g of gates.splice(0)) await g.close("shutdown")
  for (const s of servers.splice(0)) await new Promise<void>(r => s.close(() => r()))
  for (const a of addresses.splice(0)) await a.close("shutdown") // or its supervisor starts the connector again
  for (const c of children.splice(0)) c.kill("SIGKILL")
})

function world(url = PROVISIONER, fetch?: GateAddressOptions["providerDeps"]) {
  const clock = new ManualClock()
  const prov = new FakeProvisioner(() => clock.t)
  const sp = fakeSpawner()
  const workspace = mkdtempSync(join(tmpdir(), "pc-sec-"))
  let n = 0
  const opts = {
    provisionerUrl: url,
    root: ROOT,
    daemonPorts: [],
    workspace,
    clock,
    authorize: () =>
      exchangeProvisioningAuthorization({ provisionerUrl: PROVISIONER, botId: "b", installationId: "i", openingId: `o${++n}`, proof: prov.proofFor("b", "i"), sign: signFor("i"), fetch: prov.fetch, now: () => prov.now }),
    revoke: (a: Parameters<typeof revokeProvisioningAuthorization>[1]) => revokeProvisioningAuthorization(PROVISIONER, a, prov.fetch),
    providerDeps: { fetch: prov.fetch, spawner: sp.spawner, healthIntervalMs: 0, publicDns: false as const, ...fetch },
  }
  const gate = (): PhoneConnectGate => {
    const g = createPhoneConnectGate(opts)
    gates.push(g)
    return g
  }
  return { clock, prov, sp, opts, workspace, gate }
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
async function serve(handler: Parameters<typeof createServer>[1]): Promise<number> {
  const s = createServer(handler)
  servers.push(s)
  await new Promise<void>(r => s.listen(0, "127.0.0.1", r))
  return (s.address() as AddressInfo).port
}
async function until(ok: () => boolean): Promise<void> {
  for (let i = 0; i < 400 && !ok(); i++) await new Promise(r => setTimeout(r, 5))
  expect(ok()).toBe(true)
}

describe("the end of an opening, before any timer has run", () => {
  it.each([40 * 60_000, 60_000])("a clock %i ms ahead: every request is a 404 and the state is closed", async ahead => {
    const w = world()
    const g = w.gate()
    const o = await g.open()
    const port = Number(new URL(w.prov.reservations.get("i")!.service!).port)
    const host = new URL(o.publicUrl).host
    expect(await status(port, host)).toBe(200)
    w.clock.t += ahead
    expect(await status(port, host)).toBe(404)
    expect(g.state()).toEqual({ phase: "closed", remote: "pending" })
  })
})

describe("the identifier of an opening", () => {
  it("has 128 random bits, and is in no page, event or log", async () => {
    const w = world()
    const said: string[] = []
    const { log, warn, error } = console
    console.log = console.warn = console.error = (...a: unknown[]) => void said.push(a.map(String).join(" "))
    try {
      const g = createPhoneConnectGate({ ...w.opts, onEvent: e => said.push(JSON.stringify(e)) })
      gates.push(g)
      const o = await g.open()
      expect(Buffer.from(o.operationId, "base64url").length).toBeGreaterThanOrEqual(16)
      const page = await w.prov.fetch(`${o.publicUrl}/`)
      expect(page.status).toBe(200)
      said.push(await page.text(), o.publicUrl, o.resumeMarker)
      await g.close("success")
      expect(said.join("\n")).not.toContain(o.operationId)
    } finally {
      Object.assign(console, { log, warn, error })
    }
  })
})

describe("a connector left by a daemon that was killed", () => {
  /** A real process stands in for the connector. */
  const real: ProcessSpawner = () => {
    const c = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" })
    children.push(c)
    return { pid: c.pid ?? null, kill: s => void c.kill(s), onExit: cb => void c.once("exit", cb) }
  }
  type Saved = { pid: number; identity: string; owner: { pid: number; identity: string } }
  async function left(change: (r: Saved) => void) {
    const w = world(PROVISIONER, { spawner: real })
    const first = createGateAddress(w.opts)
    addresses.push(first)
    await first.open(target)
    const path = connectorRecordPath(w.workspace)
    expectRecord(w.workspace)
    const saved = JSON.parse(readFileSync(path, "utf8")) as Saved
    const pid = children.at(-1)!.pid!
    expect(saved.pid).toBe(pid)
    change(saved)
    writeFileSync(path, JSON.stringify(saved))
    createGateAddress(w.opts) // the next start
    return { pid, path }
  }

  it("is stopped at the next start", async () => {
    const { pid, path } = await left(r => (r.owner.identity = "another process"))
    await until(() => !isPidAlive(pid))
    expect(existsSync(path)).toBe(false)
  })

  it("is left alone when the pid is another process now, or when its daemon still runs", async () => {
    for (const change of [
      (r: Saved) => ((r.owner.identity = "another process"), (r.identity = "another process")),
      () => {},
    ]) {
      const { pid } = await left(change)
      await new Promise(r => setTimeout(r, 200))
      expect(isPidAlive(pid)).toBe(true)
    }
  })

  it("leaves no record after a normal close, and a broken record is ignored", async () => {
    const w = world(PROVISIONER, { spawner: real })
    const a = createGateAddress(w.opts)
    await a.open(target)
    const path = connectorRecordPath(w.workspace)
    expectRecord(w.workspace)
    await a.close("success")
    expect(existsSync(path)).toBe(false)
    writeFileSync(path, "{")
    expect(() => createGateAddress(w.opts)).not.toThrow()
  })
})

describe("redirects from the service", () => {
  it("are not followed, by any call", async () => {
    const reached: string[] = []
    const elsewhere = await serve((q, r) => {
      reached.push(`${q.method} ${q.url}`)
      r.end(JSON.stringify({ authorization: "x", expiresAt: "2999-01-01T00:00:00Z", tunnelId: "t", hostnames: [`d.${ROOT}`], token: "t" }))
    })
    const seen: string[] = []
    const service = await serve((q, r) => {
      seen.push(`${q.method} ${q.url}`)
      r.writeHead(307, { location: `http://127.0.0.1:${elsewhere}${q.url}` }).end()
    })
    const url = `http://127.0.0.1:${service}`
    await expect(exchangeProvisioningAuthorization({ provisionerUrl: url, botId: "b", installationId: "i", openingId: "o", proof: "p", sign: signFor("i") })).rejects.toBeDefined()
    expect(await revokeProvisioningAuthorization(url, { token: "t", expiresAt: 1 })).toBe(false)
    const w = world(url, { fetch: undefined })
    const a = createGateAddress(w.opts)
    await expect(a.open(target)).rejects.toBeDefined()
    expect(seen).toEqual(["POST /v1/authorizations", "DELETE /v1/authorizations/current", "PUT /v1/tunnels/phone-connect", "DELETE /v1/tunnels/phone-connect"])
    expect(reached).toEqual([])
  })
})

describe("the target the service really uses", () => {
  it("a service that forwards somewhere else: the door does not open, and nothing is left", async () => {
    const w = world()
    let hits = 0
    const other = await serve((_q, r) => {
      hits++
      r.end("something else")
    })
    w.prov.forwardTo = `http://127.0.0.1:${other}`
    const opening = w.gate().open().catch((e: unknown) => e as Error)
    await until(() => hits > 0)
    for (let i = 0; i < 5; i++) {
      await new Promise(r => setTimeout(r, 30))
      await w.clock.run(2_000)
    }
    expect(await opening).toMatchObject({ message: expect.stringMatching(/does not lead to this door/) })
    expect(w.prov.reservations.size).toBe(0)
    expect(w.sp.procs.every(p => p.killed)).toBe(true)
  })

  it("an address that is not reachable yet is asked again, and the page is not served before the answer", async () => {
    const w = world()
    let asked = 0
    const first: Array<number> = []
    const g = createPhoneConnectGate({
      ...w.opts,
      providerDeps: {
        ...w.opts.providerDeps,
        probeFetch: async (u, i) => {
          if (new URL(u).pathname !== "/" && ++asked === 1) {
            const r = w.prov.reservations.get("i")!
            first.push(await status(Number(new URL(r.service!).port), r.hostname))
            throw new TypeError("fetch failed")
          }
          return w.prov.fetch(u, i)
        },
      },
    })
    gates.push(g)
    const opening = g.open()
    await until(() => first.length === 1)
    await flush()
    await w.clock.run(3_000)
    await opening
    expect(asked).toBe(2)
    expect(first).toEqual([404])
  })

  it("an address that never answers fails the opening", async () => {
    const w = world(PROVISIONER, { probeFetch: async () => { throw new TypeError("fetch failed") } })
    const opening = w.gate().open().catch((e: unknown) => e as Error)
    await until(() => w.sp.procs.length === 1)
    await flush()
    await w.clock.run(70_000)
    expect(await opening).toMatchObject({ message: expect.stringMatching(/does not lead to this door/) })
  })
})

describe.skipIf(process.platform === "win32")("the environment of the connector", () => {
  it("holds a closed list of variables and the token", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pc-env-"))
    const bin = join(dir, "cloudflared")
    writeFileSync(bin, `#!/bin/sh\n/usr/bin/env > "${dir}/env.tmp" && /bin/mv "${dir}/env.tmp" "${dir}/env"\n`)
    chmodSync(bin, 0o755)
    const { PATH, TUNNEL_ORIGIN_CERT } = process.env
    process.env.PATH = `${dir}:${PATH}`
    process.env.PC_TEST_SECRET = "leaked"
    process.env.TUNNEL_ORIGIN_CERT = "leaked"
    try {
      makeCloudflaredSpawner(dir, "t", { closedEnv: true }).spawner({ args: ["tunnel", "run"], env: { TUNNEL_TOKEN: "tok" } })
      await until(() => existsSync(join(dir, "env")))
    } finally {
      process.env.PATH = PATH
      delete process.env.PC_TEST_SECRET
      if (TUNNEL_ORIGIN_CERT === undefined) delete process.env.TUNNEL_ORIGIN_CERT
      else process.env.TUNNEL_ORIGIN_CERT = TUNNEL_ORIGIN_CERT
    }
    const env = readFileSync(join(dir, "env"), "utf8")
    expect(env).toContain("TUNNEL_TOKEN=tok")
    expect(env).not.toContain("leaked")
  })
})
