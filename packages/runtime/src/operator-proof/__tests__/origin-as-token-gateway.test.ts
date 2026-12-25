/**
 * `defaults.identity.originAsToken` on a real gateway (temporary home and workspace, a free port, never the real daemon):
 * what stands in for the daemon token, with the setting absent and closed, on a write, a write under `refuseUnlessAuthorizedWrite`,
 * a protected read and the terminal upgrade.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { request as httpRequest } from "node:http"
import { createServer, type AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { mintAppEmbedToken } from "../../embed-tokens.js"
import { createGateway, type GatewayHandle } from "../../index.js"
import { mintSessionToken, SESSION_TOKEN_HEADER } from "../../sessions/credentials.js"
import { ensureOperatorCredentialFile, operatorCredentialHeaders } from "../client.js"
import { resetOriginAcceptance, noteOriginAsTokenChange } from "../origin-acceptance.js"
import { noteAnonymousOperatorChange, resetAnonymousOperatorPolicy } from "../policy.js"
import { resetReservedActCounts } from "../reserved-acts.js"

const TOKEN = "test-daemon-token"
let home: string
let prev: string | undefined
let gw: GatewayHandle | undefined
const dirs: string[] = []

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const srv = createServer()
    srv.once("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as AddressInfo).port
      srv.close(() => resolve(port))
    })
  })

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "op-origin-gw-"))
  dirs.push(home)
  prev = process.env.AGENTPROTO_HOME
  process.env.AGENTPROTO_HOME = home
  ensureOperatorCredentialFile()
  resetReservedActCounts()
  resetAnonymousOperatorPolicy()
  resetOriginAcceptance()
})
afterEach(async () => {
  await gw?.stop().catch(() => {})
  gw = undefined
  if (prev === undefined) delete process.env.AGENTPROTO_HOME
  else process.env.AGENTPROTO_HOME = prev
  resetAnonymousOperatorPolicy()
  resetOriginAcceptance()
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true })
})

async function boot(): Promise<GatewayHandle> {
  const workspace = await mkdtemp(join(tmpdir(), "op-origin-ws-"))
  dirs.push(workspace)
  gw = await createGateway({ workspace, specs: [], port: await freePort(), boot: false, persist: false, token: TOKEN, spawnPty: (async () => { throw new Error("unused") }) as never })
  return gw
}

const setting = async (value: "refuse" | undefined): Promise<void> => {
  await writeFile(join(home, "config.json"), JSON.stringify({ defaults: { identity: value === undefined ? {} : { originAsToken: value } } }))
  noteAnonymousOperatorChange()
  noteOriginAsTokenChange()
}

type Surface = "write /sessions" | "write under refuseUnlessAuthorizedWrite" | "protected read" | "terminal"
const SURFACES: ReadonlyArray<{ name: Surface; method: string; path: string; body?: string }> = [
  { name: "write /sessions", method: "POST", path: "/sessions/none/model", body: "{}" },
  { name: "write under refuseUnlessAuthorizedWrite", method: "POST", path: "/apps/none/apply", body: "{}" },
  { name: "protected read", method: "GET", path: "/sessions/none/screencast.jpg" },
  { name: "terminal", method: "GET", path: "/sessions/none/pty" },
]

/** The status the daemon gave: a raw request, so the `Upgrade` and `Host` headers are ours. */
function status(base: string, s: (typeof SURFACES)[number], headers: Record<string, string>): Promise<number> {
  const u = new URL(base)
  return new Promise((resolve, reject) => {
    const r = httpRequest({ host: u.hostname, port: u.port, path: s.path, method: s.method, headers: { ...(s.body !== undefined ? { "content-type": "application/json", "content-length": String(s.body.length) } : {}), ...(s.name === "terminal" ? { connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==" } : {}), ...headers } }, res => {
      res.resume()
      resolve(res.statusCode ?? 0)
    })
    r.on("upgrade", (res, socket) => {
      socket.destroy()
      resolve(res.statusCode ?? 0)
    })
    r.on("error", reject)
    r.end(s.body)
  })
}

interface Credential {
  name: string
  headers: (base: string, s: (typeof SURFACES)[number]) => Record<string, string>
  query?: string
  /** Accepted with the setting absent / closed, per surface; "no" means refused (401 or 403). */
  absent: (s: Surface) => boolean
  closed: (s: Surface) => boolean
}

const OPERATOR = (base: string, s: (typeof SURFACES)[number]): Record<string, string> => operatorCredentialHeaders({ url: `${base}${s.path}`, method: s.method, ...(s.body !== undefined ? { body: s.body } : {}), env: {} })
const CREDENTIALS: readonly Credential[] = [
  { name: "the daemon token", headers: () => ({ authorization: `Bearer ${TOKEN}` }), absent: () => true, closed: () => true },
  { name: "an operator proof", headers: OPERATOR, absent: () => false, closed: () => true },
  { name: "a paired device proof", headers: (base, s) => operatorCredentialHeaders({ url: `${base}${s.path}`, method: s.method, ...(s.body !== undefined ? { body: s.body } : {}), env: {}, origin: "paired:01234567" }), absent: () => false, closed: () => true },
  // Closing never opens a route a session has not today: a session proof alone is refused in both settings.
  { name: "a session proof", headers: () => ({ [SESSION_TOKEN_HEADER]: mintSessionToken("s-origin-test") }), absent: () => false, closed: () => false },
  { name: "an Origin of the list", headers: () => ({ origin: "http://localhost:3000" }), absent: () => true, closed: () => false },
  { name: "a foreign Origin", headers: () => ({ origin: "http://evil.example" }), absent: () => false, closed: () => false },
  { name: "a same-origin read from a daemon page", headers: base => ({ "sec-fetch-site": "same-origin", referer: `${base}/apps/some-app/ui` }), absent: s => s === "protected read" || s === "terminal", closed: () => false },
  { name: "a widget token (?et=)", headers: () => ({}), query: "et", absent: () => true, closed: () => true },
  { name: "nothing", headers: () => ({}), absent: () => false, closed: () => false },
]

describe("what stands in for the daemon token: credential x setting x surface", () => {
  for (const mode of ["absent", "closed"] as const) {
    for (const surface of SURFACES) {
      for (const cred of CREDENTIALS) {
        const accepted = (mode === "absent" ? cred.absent : cred.closed)(surface.name)
        it(`${mode} / ${surface.name} / ${cred.name}: ${accepted ? "accepted" : "refused"}`, async () => {
          const g = await boot()
          await setting(mode === "closed" ? "refuse" : undefined)
          const s = cred.query === "et" ? { ...surface, path: `${surface.path}?et=${mintAppEmbedToken("origin-test")}` } : surface
          const code = await status(g.url, s, cred.headers(g.url, surface))
          // A refusal is 401 (no usable credential) or 403 (a foreign page); an accepted call goes on to the route, which finds nothing there.
          if (accepted) expect([401, 403], `status ${code}`).not.toContain(code)
          else expect([401, 403], `status ${code}`).toContain(code)
        })
      }
    }
  }
})

describe("closing the setting never opens anything a credential did not have", () => {
  it("for every credential but the operator and a paired device, accepted once closed implies accepted with the setting absent", () => {
    for (const cred of CREDENTIALS) {
      if (cred.name === "an operator proof" || cred.name === "a paired device proof") continue
      for (const s of SURFACES) if (cred.closed(s.name)) expect(cred.absent(s.name), `${cred.name} / ${s.name}`).toBe(true)
    }
  })
})

describe("the setting itself and the counts", () => {
  it("is reserved to the operator: a call with the daemon token only cannot change it", async () => {
    const g = await boot()
    const res = await fetch(`${g.url}/config`, { method: "PATCH", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: JSON.stringify({ key: "defaults.identity.originAsToken", value: "refuse" }) })
    await res.text()
    expect(res.status).not.toBe(200)
    const body = await fetch(`${g.url}/identity`, { headers: { authorization: `Bearer ${TOKEN}` } }).then(r => r.json() as Promise<Record<string, unknown>>)
    expect(body.originAsToken).toBe("allow")
  })

  it("GET /identity counts what was accepted without the token, by path and route template, and shows the setting", async () => {
    const g = await boot()
    await status(g.url, SURFACES[2]!, { origin: "http://localhost:3000" })
    await status(g.url, SURFACES[2]!, { "sec-fetch-site": "same-origin", referer: `${g.url}/apps/some-app/ui` })
    await status(g.url, SURFACES[0]!, { origin: "http://localhost:3000" })
    const body = await fetch(`${g.url}/identity`, { headers: { authorization: `Bearer ${TOKEN}` } }).then(r => r.json() as Promise<Record<string, unknown>>)
    const counts = body.acceptedWithoutToken as Record<string, { total: number; via: Record<string, number> }>
    expect(counts.origin!.total).toBeGreaterThanOrEqual(2)
    expect(counts.origin!.via["GET /sessions/:id/screencast.jpg"] ?? counts.origin!.via["GET /sessions/:id/:id"]).toBeGreaterThanOrEqual(1)
    expect(counts.same_origin!.total).toBeGreaterThanOrEqual(1)
    expect(Object.keys(counts.origin!.via).every(k => !/none/.test(k))).toBe(true)
    expect(body.originAsToken).toBe("allow")
    expect(body.originAsTokenProblem).toBeNull()
  })
})
