/**
 * `app serve` answers `/__agentproto/*` only to its own pages. Every case goes through a real http
 * server (the shared request handler), with the headers a browser would send. A refusal must call
 * no tool and write nothing in inbox/.
 */
import { afterEach, describe, expect, it } from "vitest"
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises"
import { createServer, request as httpRequest, type Server } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { buildBridgeScript, createAppServeRequestHandler } from "../app-serve.js"
import { parseAllowOrigins, publicUrlOrigin, type BridgeOriginPolicy } from "../app-serve-origin.js"

const cleanup: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const c of cleanup.splice(0)) await c()
})

interface Started {
  port: number
  clientCalls: () => number
  inbox: () => Promise<string[]>
}

async function start(policy?: BridgeOriginPolicy): Promise<Started> {
  const dir = await mkdtemp(join(tmpdir(), "app-serve-origin-"))
  await mkdir(join(dir, "ui"), { recursive: true })
  await writeFile(join(dir, "ui", "index.html"), "<html><head></head><body>PAGE</body></html>")
  let calls = 0
  const handler = createAppServeRequestHandler({
    uiRoot: join(dir, "ui"),
    appDir: dir,
    bridgeScript: buildBridgeScript("/__agentproto/tool-call"),
    allowedTools: undefined,
    getClient: async () => {
      calls += 1
      throw new Error("no daemon in this test") // an accepted call reaches here and answers 502
    },
    ...(policy ? { bridgePolicy: policy } : {}),
  })
  const server: Server = createServer(handler)
  await new Promise<void>(r => server.listen(0, "127.0.0.1", r))
  cleanup.push(async () => {
    await new Promise<void>(r => server.close(() => r()))
    await rm(dir, { recursive: true, force: true })
  })
  const addr = server.address()
  return {
    port: addr && typeof addr === "object" ? addr.port : 0,
    clientCalls: () => calls,
    inbox: async () => readdir(join(dir, "inbox")).catch(() => [] as string[]),
  }
}

interface Reply {
  status: number
  headers: Record<string, string | string[] | undefined>
  body: string
}

function send(port: number, method: string, path: string, headers: Record<string, string>, body?: string): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, method, path, headers: { connection: "close", ...headers } }, res => {
      let data = ""
      res.setEncoding("utf8")
      res.on("data", c => (data += c))
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: data }))
    })
    req.on("error", reject)
    req.end(body)
  })
}

const call = (s: Started, headers: Record<string, string>) =>
  send(s.port, "POST", "/__agentproto/tool-call", { host: `127.0.0.1:${s.port}`, "content-type": "application/json", ...headers }, JSON.stringify({ name: "app_list" }))
const upload = (s: Started, headers: Record<string, string>) =>
  send(s.port, "POST", "/__agentproto/upload?filename=x.txt", { host: `127.0.0.1:${s.port}`, ...headers }, "bytes")

describe("app serve bridge: who may call it", () => {
  it("accepts a request with no Origin (a script) and sends no CORS header", async () => {
    const s = await start()
    const r = await call(s, {})
    expect(r.status).toBe(502) // reached the tool path
    expect(s.clientCalls()).toBe(1)
    expect(r.headers["access-control-allow-origin"]).toBeUndefined()
  })

  it("refuses a request with no Origin that the browser marks cross-site", async () => {
    const s = await start()
    const r = await call(s, { "sec-fetch-site": "cross-site" })
    expect(r.status).toBe(403)
    expect(s.clientCalls()).toBe(0)
  })

  it("accepts its own page: Origin equal to the served address, and echoes that origin, not *", async () => {
    const s = await start()
    const origin = `http://127.0.0.1:${s.port}`
    const r = await call(s, { origin, "sec-fetch-site": "same-origin" })
    expect(r.status).toBe(502)
    expect(s.clientCalls()).toBe(1)
    expect(r.headers["access-control-allow-origin"]).toBe(origin)
    expect(r.headers.vary).toContain("Origin")
  })

  it("accepts a loopback page on another port (a dev server)", async () => {
    const s = await start()
    for (const origin of ["http://localhost:5173", "http://127.0.0.1:3000", "http://[::1]:8080"]) {
      const r = await call(s, { origin })
      expect(r.status, origin).toBe(502)
      expect(r.headers["access-control-allow-origin"], origin).toBe(origin)
    }
  })

  it("refuses another site, null, a file page and a bad Origin with 403 before any tool or write", async () => {
    const s = await start()
    for (const origin of ["https://evil.example", "http://evil.example:8890", "null", "file://", "not a url", "http://127.0.0.1.evil.example"]) {
      const a = await call(s, { origin })
      expect(a.status, origin).toBe(403)
      expect(a.headers["access-control-allow-origin"], origin).toBeUndefined()
      const b = await upload(s, { origin })
      expect(b.status, origin).toBe(403)
    }
    expect(s.clientCalls()).toBe(0)
    expect(await s.inbox()).toEqual([])
  })

  it("an upload from its own page is written, from another site it is not", async () => {
    const s = await start()
    const bad = await upload(s, { origin: "https://evil.example" })
    expect(bad.status).toBe(403)
    expect(await s.inbox()).toEqual([])
    const ok = await upload(s, { origin: `http://127.0.0.1:${s.port}` })
    expect(ok.status).toBe(200)
    expect((await s.inbox()).length).toBe(1)
  })

  it("preflight: answered with CORS for an accepted origin, 403 without any for another", async () => {
    const s = await start()
    const good = await send(s.port, "OPTIONS", "/__agentproto/tool-call", {
      host: `127.0.0.1:${s.port}`,
      origin: "http://localhost:5173",
      "access-control-request-method": "POST",
    })
    expect(good.status).toBe(204)
    expect(good.headers["access-control-allow-origin"]).toBe("http://localhost:5173")
    const bad = await send(s.port, "OPTIONS", "/__agentproto/tool-call", {
      host: `127.0.0.1:${s.port}`,
      origin: "https://evil.example",
      "access-control-request-method": "POST",
    })
    expect(bad.status).toBe(403)
    expect(bad.headers["access-control-allow-origin"]).toBeUndefined()
  })

  it("on a loopback bind, a Host that is not loopback is refused even with a matching Origin (a name pointed at 127.0.0.1)", async () => {
    const s = await start()
    const r = await send(
      s.port,
      "POST",
      "/__agentproto/tool-call",
      { host: `evil.example:${s.port}`, origin: `http://evil.example:${s.port}`, "content-type": "application/json" },
      JSON.stringify({ name: "app_list" }),
    )
    expect(r.status).toBe(403)
    expect(s.clientCalls()).toBe(0)
    const u = await send(s.port, "POST", "/__agentproto/upload?filename=x.txt", { host: `evil.example:${s.port}` }, "bytes")
    expect(u.status).toBe(403)
    expect(await s.inbox()).toEqual([])
  })

  it("the page itself is still served to any Host, with no CORS header for a foreign origin", async () => {
    const s = await start()
    const r = await send(s.port, "GET", "/", { host: `127.0.0.1:${s.port}`, origin: "https://evil.example" })
    expect(r.status).toBe(200)
    expect(r.body).toContain("PAGE")
    expect(r.headers["access-control-allow-origin"]).toBeUndefined()
  })

  it("--allow-origin: that origin is accepted, with its host on a loopback bind (a tunnel in front); another one still is not", async () => {
    const parsed = parseAllowOrigins(["https://clips.example"])
    if (!("origins" in parsed)) throw new Error("parse")
    const s = await start({ listenHost: "127.0.0.1", allowOrigins: parsed.origins })
    const ok = await send(
      s.port,
      "POST",
      "/__agentproto/tool-call",
      { host: "clips.example", origin: "https://clips.example", "content-type": "application/json" },
      JSON.stringify({ name: "app_list" }),
    )
    expect(ok.status).toBe(502)
    expect(ok.headers["access-control-allow-origin"]).toBe("https://clips.example")
    const other = await call(s, { origin: "https://evil.example" })
    expect(other.status).toBe(403)
  })

  it("beyond loopback (--host) the Host check is not applied and the served address is still its own origin", async () => {
    const s = await start({ listenHost: "0.0.0.0", allowOrigins: [] })
    const lan = await send(
      s.port,
      "POST",
      "/__agentproto/tool-call",
      { host: "192.168.1.20:8890", origin: "http://192.168.1.20:8890", "content-type": "application/json" },
      JSON.stringify({ name: "app_list" }),
    )
    expect(lan.status).toBe(502)
    const evil = await send(
      s.port,
      "POST",
      "/__agentproto/tool-call",
      { host: "192.168.1.20:8890", origin: "https://evil.example", "content-type": "application/json" },
      JSON.stringify({ name: "app_list" }),
    )
    expect(evil.status).toBe(403)
  })
})

describe("--allow-origin and the public URL", () => {
  it("accepts http(s) origins only: no *, no null, no path, no credentials", () => {
    expect(parseAllowOrigins(["https://a.example", "http://b.example:81", "https://a.example"])).toEqual({
      origins: ["https://a.example", "http://b.example:81"],
    })
    for (const bad of ["*", "null", "file://", "https://a.example/x", "https://u:p@a.example", "ftp://a.example", "nope"]) {
      expect(parseAllowOrigins([bad]), bad).toHaveProperty("error")
    }
  })

  it("the origin of AGENTPROTO_PUBLIC_URL is a declared one; a missing or bad value is none", () => {
    expect(publicUrlOrigin({ AGENTPROTO_PUBLIC_URL: "https://x.example/apps/y" } as NodeJS.ProcessEnv)).toBeUndefined()
    expect(publicUrlOrigin({ AGENTPROTO_PUBLIC_URL: "https://x.example" } as NodeJS.ProcessEnv)).toBe("https://x.example")
    expect(publicUrlOrigin({} as NodeJS.ProcessEnv)).toBeUndefined()
  })
})

// The type import above is only used for the fake client the handler never reaches here.
export type { Client }
