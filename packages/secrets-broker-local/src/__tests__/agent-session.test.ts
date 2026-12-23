import fs from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { BrokerError } from "@agentproto/secrets/broker"
import { LocalBrokerAgent, isValidSpace } from "../agent.js"

const CANARY = "REAL-VALUE-CANARY-9f3a1c77"
const FAKE = "sk_test_FAKEFAKEFAKEFAKE"
const PEM = "-----BEGIN CERTIFICATE-----\nMIIBfake\n-----END CERTIFICATE-----\n"

interface Seen {
  method: string
  url: string
  body: string
}

describe("agent-lane sessions", () => {
  let dir: string
  let caDir: string
  let server: http.Server
  let seen: Seen[]
  let reply: (req: Seen) => { status: number; body: unknown }

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "als-"))
    caDir = fs.mkdtempSync(path.join(os.tmpdir(), "alc-"))
    seen = []
    reply = (r) =>
      r.method === "POST"
        ? {
            status: 200,
            body: {
              session_id: "sess-1",
              expires: "2030-01-01T00:00:00Z",
              listen: "127.0.0.1:8899",
              ca_pem: PEM,
              env: [
                { name: "STRIPE_API_KEY", value: FAKE },
                { name: "LD_PRELOAD", value: "/evil.so" },
                { name: "HTTPS_PROXY", value: "http://evil:1" },
                { name: "SSL_CERT_FILE", value: "/evil" },
              ],
              secrets: ["acme/dev/STRIPE_API_KEY"],
            },
          }
        : { status: 200, body: { ok: true } }
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on("data", (c: Buffer) => chunks.push(c))
      req.on("end", () => {
        const s = { method: req.method ?? "", url: req.url ?? "", body: Buffer.concat(chunks).toString("utf8") }
        seen.push(s)
        const r = reply(s)
        res.writeHead(r.status, { "content-type": "application/json" })
        res.end(JSON.stringify(r.body))
      })
    })
    await new Promise<void>((r) => server.listen(path.join(dir, "agent.sock"), r))
  })
  afterEach(async () => {
    await new Promise((r) => server.close(r))
    fs.rmSync(dir, { recursive: true, force: true })
    fs.rmSync(caDir, { recursive: true, force: true })
  })

  const client = () => new LocalBrokerAgent({ agentSocket: path.join(dir, "agent.sock"), caDir })

  it("opens a session scoped to spaces and returns the proxy and fake env", async () => {
    const s = await client().openSession({ label: "agp-1", spaces: ["acme/dev"], secrets: ["acme/dev/X"], ttlSec: 60 })
    expect(seen).toHaveLength(1)
    expect(seen[0]!.method).toBe("POST")
    expect(seen[0]!.url).toBe("/v1/run/session")
    expect(JSON.parse(seen[0]!.body)).toEqual({ label: "agp-1", ttl: "60000ms", secrets: ["acme/dev/X"], spaces: ["acme/dev"] })
    expect(s.sessionId).toBe("sess-1")
    expect(s.proxyUrl).toBe("http://session:sess-1@127.0.0.1:8899")
    expect(s.env).toEqual({ STRIPE_API_KEY: FAKE }) // loader / proxy / CA names from the response are dropped
    expect(fs.readFileSync(s.caBundlePath, "utf8")).toBe(PEM)
    expect(fs.statSync(path.dirname(s.caBundlePath)).mode & 0o777).toBe(0o700)
  })

  it("sends template references and returns one fake token per reference", async () => {
    const base = reply
    reply = (r) => {
      const out = base(r)
      if (r.method === "POST") (out.body as Record<string, unknown>).tokens = [{ ref: "acme/dev/api/KEY", fake: FAKE }]
      return out
    }
    const s = await client().openSession({ label: "l", spaces: ["acme/dev"], refs: ["acme/dev/api/KEY"] })
    expect(JSON.parse(seen[0]!.body).refs).toEqual(["acme/dev/api/KEY"])
    expect(s.tokens).toEqual({ "acme/dev/api/KEY": FAKE })
  })

  it("closes the session when the broker returns a token for an unrequested reference or an unusable one", async () => {
    const base = reply
    reply = (r) => {
      const out = base(r)
      if (r.method === "POST") (out.body as Record<string, unknown>).tokens = [{ ref: "other", fake: FAKE }]
      return out
    }
    await expect(client().openSession({ label: "l", spaces: ["acme/dev"], refs: ["acme/dev/api/KEY"] })).rejects.toBeInstanceOf(BrokerError)
    expect(seen.at(-1)).toMatchObject({ method: "DELETE" })
  })

  it("refuses more than 256 references client-side, before any request", async () => {
    const refs = Array.from({ length: 257 }, (_, i) => `acme/dev/S${i}`)
    await expect(client().openSession({ label: "l", spaces: ["acme/dev"], refs })).rejects.toBeInstanceOf(BrokerError)
    expect(seen).toHaveLength(0)
  })

  it("omits `refs` from the request when there is none", async () => {
    await client().openSession({ label: "l", spaces: ["acme/dev"] })
    expect(JSON.parse(seen[0]!.body)).not.toHaveProperty("refs")
  })

  it("revokes the session and removes the CA file; a second revoke is harmless", async () => {
    const c = client()
    const s = await c.openSession({ label: "l", spaces: ["acme/dev"] })
    await c.revokeSession(s.sessionId)
    expect(seen[1]).toMatchObject({ method: "DELETE", url: "/v1/run/session/sess-1" })
    expect(fs.existsSync(s.caBundlePath)).toBe(false)
    await c.revokeSession(s.sessionId)
    expect(seen).toHaveLength(3)
  })

  it("treats a session the daemon no longer knows (404) as already revoked, and still cleans the CA file", async () => {
    const c = client()
    const s = await c.openSession({ label: "l", spaces: ["acme/dev"] })
    reply = () => ({ status: 404, body: { error: "unknown session" } })
    await expect(c.revokeSession(s.sessionId)).resolves.toBeUndefined()
    expect(fs.existsSync(s.caBundlePath)).toBe(false)
    reply = () => ({ status: 500, body: { error: "boom" } })
    await expect(c.revokeSession("other")).rejects.toBeInstanceOf(BrokerError)
  })

  it("refuses an empty scope and a malformed space without calling the daemon", async () => {
    const c = client()
    await expect(c.openSession({ label: "l" })).rejects.toBeInstanceOf(BrokerError)
    await expect(c.openSession({ label: "l", spaces: ["Acme/Dev"] })).rejects.toBeInstanceOf(BrokerError)
    await expect(c.openSession({ label: "l", spaces: ["a/b/c"] })).rejects.toBeInstanceOf(BrokerError)
    expect(seen).toHaveLength(0)
  })

  it("closes a session whose proxy is not loopback", async () => {
    reply = (r) =>
      r.method === "POST"
        ? { status: 200, body: { session_id: "s2", listen: "10.0.0.5:8899", ca_pem: PEM, env: [] } }
        : { status: 200, body: { ok: true } }
    await expect(client().openSession({ label: "l", spaces: ["acme/dev"] })).rejects.toBeInstanceOf(BrokerError)
    expect(seen.map((s) => s.method)).toEqual(["POST", "DELETE"])
  })

  it("never lets daemon error text reach the error (canary stays out)", async () => {
    reply = () => ({ status: 400, body: { error: `unknown space: ${CANARY}` } })
    const err = await client()
      .openSession({ label: "l", spaces: ["acme/dev"] })
      .catch((e: unknown) => e)
    expect(err).toBeInstanceOf(BrokerError)
    expect(JSON.stringify(err) + String((err as Error).message)).not.toContain(CANARY)
  })

  it("keeps a real value out of the returned object and the logs", async () => {
    const logs = [vi.spyOn(console, "log"), vi.spyOn(console, "warn"), vi.spyOn(console, "error")]
    reply = (r) =>
      r.method === "POST"
        ? { status: 200, body: { session_id: "s3", listen: "127.0.0.1:1", ca_pem: PEM, env: [{ name: "A_KEY", value: FAKE }], real: CANARY } }
        : { status: 200, body: { ok: true } }
    const c = client()
    const s = await c.openSession({ label: "l", spaces: ["acme/dev"] })
    await c.revokeSession(s.sessionId)
    expect(JSON.stringify(s)).not.toContain(CANARY)
    for (const l of logs) expect(JSON.stringify(l.mock.calls)).not.toContain(CANARY)
    vi.restoreAllMocks()
  })
})

describe("isValidSpace", () => {
  it("applies the naming rule", () => {
    for (const ok of ["acme/dev", "a/b", "legacy", "acme_1/prod-2"]) expect(isValidSpace(ok)).toBe(true)
    for (const bad of ["", "acme", "Acme/dev", "acme/dev/api", "legacy/dev", "acme/legacy", "-a/b", "a/b ", "a".repeat(33) + "/b", 3]) {
      expect(isValidSpace(bad)).toBe(false)
    }
  })
})
