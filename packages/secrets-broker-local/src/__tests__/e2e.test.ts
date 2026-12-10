import fs from "node:fs"
import http from "node:http"
import path from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { BrokerError } from "@agentproto/secrets/broker"
import { seal } from "@agentproto/secrets/seal"
import { LocalBroker, LocalBrokerAgent } from "../index.js"
import { unixRequest } from "../unix-http.js"
import { startDaemon, type Daemon } from "./helpers/daemon.js"

// End-to-end against the real broker daemon binary. Skipped unless LOCAL_BROKER_BIN points at it.
const BIN = process.env.LOCAL_BROKER_BIN
const d = BIN ? describe : describe.skip
const REAL = "TEST_CANARY_SECRET_" + Math.random().toString(16).slice(2, 14)

interface Seen { method: string; url: string; auth?: string; body: string }
let up: http.Server, seen: Seen[] = [], upPort = 0
let daemon: Daemon, broker: LocalBroker, fake = "", agent: LocalBrokerAgent

const relay = async (sessionId: string, name: string, p: string, o: { method?: string; auth?: string } = {}) => {
  const [host, port] = daemon.listen.split(":")
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const r = http.request({ host, port: Number(port), method: o.method ?? "GET", path: `/relay/${name.toLowerCase()}${p}`, headers: { "x-broker-session": sessionId, ...(o.auth ? { authorization: o.auth } : {}) }, agent: false }, (res) => {
      const c: Buffer[] = []
      res.on("data", (x) => c.push(x))
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(c).toString() }))
    })
    r.on("error", reject)
    r.end()
  })
}

d("LocalBroker against the real daemon", () => {
  beforeAll(async () => {
    up = http.createServer((req, res) => {
      const c: Buffer[] = []
      req.on("data", (x) => c.push(x))
      req.on("end", () => {
        seen.push({ method: req.method!, url: req.url!, auth: req.headers.authorization, body: Buffer.concat(c).toString() })
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ ok: true, echoAuth: req.headers.authorization }))
      })
    })
    await new Promise<void>((r) => up.listen(0, "127.0.0.1", r))
    upPort = (up.address() as { port: number }).port
    daemon = await startDaemon(BIN!)
    broker = new LocalBroker({ stateDir: daemon.stateDir })
    agent = broker.agentClient()
  })
  afterAll(async () => {
    await daemon?.stop()
    up?.close()
  })

  it("status: unlocked, empty, no mlock failure bookkeeping lost", async () => {
    const s = await broker.status()
    expect(s).toMatchObject({ locked: false, secrets: 0, sessions: 0 })
    expect(typeof s.mlockFailures).toBe("number")
  })

  it("sealKey + importSealed (seal v1 produced by @agentproto/secrets) returns a fake, never the value", async () => {
    const k = await broker.sealKey()
    expect(k.alg).toBe("x25519-hkdf-sha256-aes256gcm")
    expect(k.keyId.length).toBeGreaterThan(4)
    const sealed = await seal(REAL, k.publicKey)
    const r = await broker.importSealed({
      slug: "UPKEY",
      sealed,
      egress: {
        origins: [`http://localhost:${upPort}`],
        methods: ["GET", "HEAD", "POST"],
        locations: [{ in: "header", name: "authorization", scheme: "bearer" }],
        allowPrivate: true,
        fake: { env: "UPKEY" },
      },
    })
    fake = r.fake
    expect(fake).not.toBe(REAL)
    expect(fake.length).toBe(REAL.length)
    expect(JSON.stringify(r)).not.toContain(REAL)
  })

  it("listSecrets: metadata only (no value, no fake) on admin and agent planes", async () => {
    const a = await broker.listSecrets()
    const g = await agent.listSecrets()
    for (const l of [a, g]) {
      expect(l.map((x) => x.name)).toEqual(["UPKEY"])
      const j = JSON.stringify(l)
      expect(j).not.toContain(REAL)
      expect(j).not.toContain(fake)
    }
    expect(a[0]!.origins).toEqual([`http://localhost:${upPort}`])
  })

  it("openSession: env maps VAR -> fake; the relay injects the real value on the wire only", async () => {
    const s = await broker.openSession({ label: "e2e", ttlSec: 60, mode: "open" })
    expect(s.env).toEqual({ UPKEY: fake })
    expect(Object.values(s.env)).not.toContain(REAL)
    expect(s.relay.UPKEY).toContain("/relay/upkey/")
    expect(fs.existsSync(s.caBundlePath)).toBe(true)
    seen = []
    const r = await relay(s.sessionId, "UPKEY", "/echo", { auth: `Bearer ${fake}` })
    expect(r.status).toBe(200)
    expect(seen.at(-1)!.auth).toBe(`Bearer ${REAL}`)
    expect(r.body).not.toContain(REAL)
    await broker.revokeSession(s.sessionId)
    seen = []
    const r2 = await relay(s.sessionId, "UPKEY", "/echo", { auth: `Bearer ${fake}` })
    expect([401, 407]).toContain(r2.status)
    expect(seen.length).toBe(0)
  })

  it("access requests: agent asks, human decides, the rule really widens", async () => {
    const s = await broker.openSession({ label: "req", ttlSec: 60, mode: "open" })
    seen = []
    const mod = await relay(s.sessionId, "UPKEY", "/v2/x", { method: "PUT", auth: `Bearer ${fake}` })
    expect(mod.status).toBeGreaterThanOrEqual(400)
    expect(seen.length).toBe(0)
    const req = await agent.requestAccess({ secret: "UPKEY", methods: ["PUT"], reason: "need to update a record (test)" })
    expect(req.status).toBe("pending")
    expect((await agent.requestStatus(req.id)).status).toBe("pending")
    expect((await broker.listRequests("pending")).map((x) => x.id)).toContain(req.id)
    const done = await broker.decide(req.id, "approve", "ok for the test")
    expect(done.status).toBe("approved")
    expect((await agent.requestStatus(req.id)).status).toBe("approved")
    const after = await relay(s.sessionId, "UPKEY", "/v2/x", { method: "PUT", auth: `Bearer ${fake}` })
    expect(after.status).toBe(200)
    expect(seen.at(-1)!.auth).toBe(`Bearer ${REAL}`)
    await expect(broker.decide(req.id, "deny")).rejects.toBeInstanceOf(BrokerError)
    const r2 = await agent.requestAccess({ secret: "UPKEY", methods: ["DELETE"], reason: "second (test)" })
    expect((await broker.decide(r2.id, "deny", "no")).status).toBe("denied")
    expect((await broker.listRequests("all")).length).toBe(2)
    await broker.revokeSession(s.sessionId)
  })

  it("auditTail / verifyAudit: chain intact, no value, no fake in the log", async () => {
    const tail = await broker.auditTail(200)
    expect(tail.length).toBeGreaterThan(3)
    const j = JSON.stringify(tail)
    expect(j).not.toContain(REAL)
    expect(await broker.verifyAudit()).toMatchObject({ ok: true })
    expect((await agent.auditTail(20)).length).toBeGreaterThan(0)
  })

  it("plane separation: an agent client cannot even be pointed at admin.sock", async () => {
    expect(() => new LocalBrokerAgent({ agentSocket: path.join(daemon.stateDir, "admin.sock") })).toThrow(/plane|agent\.sock/)
    for (const m of ["openSession", "revokeSession", "decide", "importSealed", "sealKey", "lock", "listRequests"]) {
      expect((agent as unknown as Record<string, unknown>)[m]).toBeUndefined()
    }
  })

  it("plane separation: the daemon's agent socket has no admin route (404/405)", async () => {
    const sock = path.join(daemon.stateDir, "agent.sock")
    const probes: Array<[ "GET" | "POST" | "DELETE", string ]> = [
      ["POST", "/v1/unlock"], ["POST", "/v1/lock"], ["POST", "/v1/secrets/X"], ["DELETE", "/v1/secrets/UPKEY"],
      ["GET", "/v1/seal-key"], ["POST", "/v1/import/X"], ["POST", "/v1/sessions"], ["DELETE", "/v1/sessions/x"],
      ["GET", "/v1/requests"], ["POST", "/v1/requests/abc/approve"], ["GET", "/v1/ca.pem"],
    ]
    for (const [m, p] of probes) {
      const r = await unixRequest(sock, { method: m, path: p })
      expect([404, 405], `${m} ${p}`).toContain(r.status)
      expect(r.text).not.toContain(REAL)
    }
    expect(fs.statSync(path.join(daemon.stateDir, "admin.sock")).mode & 0o077).toBe(0)
    expect(fs.statSync(sock).mode & 0o077).toBe(0)
  })

  it("agent text that contains a real value is refused (leak guard on the request path)", async () => {
    await expect(agent.requestAccess({ secret: "UPKEY", reason: `please use ${REAL}` })).rejects.toBeInstanceOf(BrokerError)
  })

  it("daemon output never contains the value", () => {
    expect(daemon.log()).not.toContain(REAL)
  })

  it("lock: status locked, further admin ops refused with code 'locked'", async () => {
    await broker.lock()
    expect((await broker.status()).locked).toBe(true)
    const k = await broker.sealKey().catch((e: unknown) => e)
    expect(k).toBeInstanceOf(BrokerError)
    expect((k as BrokerError).code).toBe("locked")
  })
})
