import fs from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { BrokerError } from "@agentproto/secrets/broker"
import { selectSecrets } from "../admin.js"
import { egressToRule } from "../rule.js"
import { unixJson, unixRequest } from "../unix-http.js"

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unit-"))
const sock = path.join(dir, "d.sock")
let server: http.Server

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const u = req.url ?? ""
    if (u === "/locked") {
      res.writeHead(403, { "content-type": "application/json" })
      return void res.end(JSON.stringify({ error: "vault is locked" }))
    }
    if (u === "/unlocked-note") {
      res.writeHead(400, { "content-type": "application/json" })
      return void res.end(JSON.stringify({ error: "already unlocked" }))
    }
    if (u === "/echo") {
      res.writeHead(400, { "content-type": "application/json" })
      return void res.end(JSON.stringify({ error: "bad value TEST_CANARY_DO_NOT_ECHO" }))
    }
    if (u === "/big") {
      res.writeHead(200)
      return void res.end(Buffer.alloc(2048, 97))
    }
    if (u === "/cut") {
      res.writeHead(200, { "content-length": "100" })
      res.write("abc")
      return void res.destroy()
    }
    res.writeHead(200, { "content-type": "application/json" })
    res.end("{}")
  })
  await new Promise<void>((r) => server.listen(sock, r))
})
afterAll(() => {
  server.close()
  fs.rmSync(dir, { recursive: true, force: true })
})

describe("unix http client", () => {
  it("maps 'locked' but not 'unlocked'", async () => {
    await expect(unixJson(sock, { method: "GET", path: "/locked" })).rejects.toMatchObject({ code: "locked" })
    await expect(unixJson(sock, { method: "GET", path: "/unlocked-note" })).rejects.toMatchObject({ code: "invalid_argument" })
  })
  it("opaque errors never carry the daemon text", async () => {
    const e: unknown = await unixJson(sock, { method: "GET", path: "/echo", opaqueErrors: true }).catch((x: unknown) => x)
    expect(e).toBeInstanceOf(BrokerError)
    expect(String((e as Error).message)).not.toContain("TEST_CANARY")
  })
  it("caps the response size", async () => {
    await expect(unixRequest(sock, { method: "GET", path: "/big", maxBytes: 1024 })).rejects.toMatchObject({ code: "internal" })
  })
  it("rejects when the connection closes mid-response", async () => {
    await expect(unixRequest(sock, { method: "GET", path: "/cut" })).rejects.toBeInstanceOf(BrokerError)
  })
  it("transport errors expose the code, not the socket path", async () => {
    const e: unknown = await unixRequest(path.join(dir, "missing.sock"), { method: "GET", path: "/" }).catch((x: unknown) => x)
    expect(String((e as Error).message)).not.toContain(dir)
  })
})

describe("egressToRule", () => {
  const base = { origins: ["https://api.example.com"], locations: [{ in: "header" as const, name: "authorization", scheme: "bearer" as const }] }
  it("maps an inject egress", () => {
    const r = egressToRule(base as never)
    expect(r.allowed_origins).toEqual(["https://api.example.com"])
    expect(r.max_occurrences).toBe(1)
    expect(r.locations[0]).toMatchObject({ name: "authorization", scheme: "bearer" })
  })
  it("refuses sign / parts / placeholder instead of dropping them", () => {
    expect(() => egressToRule({ ...base, mode: "sign", sign: "aws-sigv4" } as never)).toThrow(/sign/)
    expect(() => egressToRule({ ...base, parts: [{ name: "a" }, { name: "b" }] } as never)).toThrow(/parts/)
    expect(() => egressToRule({ ...base, fake: { form: "placeholder" } } as never)).toThrow(/placeholder/)
    expect(() => egressToRule({ ...base, approval: { extend: "human" } } as never)).toThrow(/approval/)
  })
})

describe("selectSecrets", () => {
  const stored = [
    { name: "a", env_var: "A_KEY", fake: "fa", rule: { allowed_origins: ["https://a.example"] } },
    { name: "b", env_var: "B_KEY", fake: "fb", rule: { allowed_origins: ["https://b.example"] } },
  ]
  it("keeps everything when no names are given, nothing for an empty list", () => {
    expect(selectSecrets(stored, undefined)).toHaveLength(2)
    expect(selectSecrets(stored, [])).toEqual([])
  })
  it("keeps only the named secrets, once each", () => {
    expect(selectSecrets(stored, ["b", "b"]).map((s) => s.name)).toEqual(["b"])
  })
  it("refuses an unknown name without echoing it", () => {
    let err: unknown
    try {
      selectSecrets(stored, ["TEST_CANARY_NAME"])
    } catch (e) {
      err = e
    }
    expect(err).toMatchObject({ code: "not_found" })
    expect(String((err as Error).message)).not.toContain("TEST_CANARY")
  })
})

describe("request lifecycle", () => {
  it("a synchronous request build failure rejects and leaves no timer to crash later", async () => {
    await expect(
      unixRequest(sock, { method: "POST", path: "/x", headers: { "x-bad": "a\nb" }, timeoutMs: 50 }),
    ).rejects.toMatchObject({ code: "invalid_argument" })
    await new Promise((r) => setTimeout(r, 200))
  })
  it("admin errors never carry the daemon's text either", async () => {
    const e: unknown = await unixJson(sock, { method: "GET", path: "/echo" }).catch((x: unknown) => x)
    expect(String((e as Error).message)).not.toContain("TEST_CANARY")
  })
})
