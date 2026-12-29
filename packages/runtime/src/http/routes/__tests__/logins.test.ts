/**
 * `/auth/logins`: who may use it, and the HTTP shape of each step. The engine
 * runs with a fake program, so no login is attempted.
 */

import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { LoginOperations, registerReauthAdapter, unregisterReauthAdapter, type LoginChild } from "@agentproto/auth"
import { httpReservedActOf } from "../../../operator-proof/http-routes.js"
import { handleLoginRoutes } from "../logins.js"
import type { ProviderCredentialGuards } from "../provider-credentials.js"

let server: Server
let base: string
let home: string
let prevHome: string | undefined
let loggedIn: boolean
let guard: { token: boolean; session: boolean; bearer?: boolean }
let print: (text: string) => void
let written: string[]

beforeEach(async () => {
  prevHome = process.env.HOME
  home = mkdtempSync(join(tmpdir(), "login-routes-"))
  process.env.HOME = home
  loggedIn = false
  written = []
  guard = { token: true, session: false }
  registerReauthAdapter({
    source: "codex",
    displayName: "Codex",
    inspect: async () => ({ loggedIn }),
    plan: () => ({ kind: "manual", instructions: "" }),
    headless: () => ({
      command: "fake",
      args: [],
      description: "fake",
      lifetimeMs: 60_000,
      readInput: t => (t.startsWith("FAKE-") ? t : undefined),
      readPrompt: o => (o.includes("ready") ? { url: "https://login.example.test", userCode: "FAKE-CODE", instructions: "i" } : undefined),
    }),
    verify: async () => ({ status: "verified", checked: [], notChecked: [], problems: [], sideEffects: [] }),
  })
  const child: LoginChild = { onOutput: l => void (print = l), onEnd: () => {}, write: l => void written.push(l), kill: () => {} }
  const operations = new LoginOperations({ spawn: () => child })
  server = createServer((req, res) => {
    const refuse = () => {
      if (guard.token) return false
      res.writeHead(401).end("{}")
      return true
    }
    const guards: ProviderCredentialGuards = { refuseToken: refuse, refuseWrite: refuse, presentsDaemonToken: () => guard.bearer !== false, isSessionPrincipal: () => guard.session }
    void handleLoginRoutes(req, res, req.url!, guards, operations).then(handled => {
      if (!handled) res.writeHead(404).end("{}")
    })
  })
  await new Promise<void>(r => server.listen(0, "127.0.0.1", r))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/auth/logins`
})
afterEach(async () => {
  unregisterReauthAdapter("codex")
  await new Promise(r => server.close(r))
  if (prevHome === undefined) delete process.env.HOME
  else process.env.HOME = prevHome
  rmSync(home, { recursive: true, force: true })
})

const post = (body: unknown) => fetch(base, { method: "POST", body: JSON.stringify(body) })
const login = async (res: Response) => ((await res.json()) as { login: Record<string, unknown> & { id: string } }).login

describe("/auth/logins", () => {
  it("start, read the code, cancel", async () => {
    const started = await post({ target: "codex" })
    expect(started.status).toBe(202)
    const { id } = await login(started)
    print("ready")
    const read = await fetch(`${base}/${id}`)
    expect(read.headers.get("cache-control")).toBe("no-store")
    expect(await login(read)).toMatchObject({ state: "waiting", prompt: { userCode: "FAKE-CODE" } })
    expect(((await (await fetch(base)).json()) as { logins: unknown[] }).logins).toHaveLength(1)
    expect(await login(await fetch(`${base}/${id}`, { method: "DELETE" }))).toMatchObject({ state: "cancelled" })
  })

  it("hands over the code the page gave, without returning it", async () => {
    const { id } = await login(await post({ target: "codex" }))
    const send = (body: unknown) => fetch(`${base}/${id}/input`, { method: "POST", body: JSON.stringify(body) })
    expect((await send({ text: "FAKE-1" })).status).toBe(409)
    print("ready")
    expect((await send({})).status).toBe(400)
    const bad = await send({ text: "secret-looking" })
    expect(bad.status).toBe(400)
    expect(await bad.text()).not.toContain("secret-looking")
    const ok = await send({ text: "FAKE-1" })
    expect(ok.status).toBe(200)
    const shown = await ok.text()
    expect(shown).toContain("confirming")
    expect(shown).not.toContain("FAKE-1")
    expect(written).toEqual(["FAKE-1"])
    expect((await fetch(`${base}/${id}/input`)).status).toBe(405)
  })

  it("reads and writes both need the credential, and a session is refused either way", async () => {
    const { id } = await login(await post({ target: "codex" }))
    for (const [state, status] of [[{ token: false, session: false }, 401], [{ token: true, session: false, bearer: false }, 401], [{ token: true, session: true }, 403]] as const) {
      guard = state
      expect((await fetch(base)).status).toBe(status)
      expect((await fetch(`${base}/${id}`)).status).toBe(status)
      expect((await post({ target: "codex" })).status).toBe(status)
      expect((await fetch(`${base}/${id}`, { method: "DELETE" })).status).toBe(status)
      expect((await fetch(`${base}/${id}/input`, { method: "POST", body: '{"text":"FAKE-1"}' })).status).toBe(status)
    }
  })

  it("refusals say why", async () => {
    expect((await post({})).status).toBe(400)
    expect((await post({ target: "codex", codexHome: 3 })).status).toBe(400)
    expect((await post({ target: "nope" })).status).toBe(404)
    expect((await fetch(`${base}/login_nope`)).status).toBe(404)
    expect((await fetch(base, { method: "PUT", body: "{}" })).status).toBe(405)
    const { id } = await login(await post({ target: "codex" }))
    const busy = await post({ target: "codex" })
    expect(busy.status).toBe(409)
    expect(await busy.json()).toMatchObject({ error: "login_in_progress", loginId: id })
    const huge = await post({ target: "codex", codexHome: "x".repeat(20_000) })
    expect(huge.status).toBe(400)
    loggedIn = true
    expect(await (await post({ target: "codex", codexHome: join(home, "x") })).json()).toMatchObject({ error: "login_exists" })
  })

  it("starting and cancelling count as host-auth acts for the operator proof", () => {
    expect(httpReservedActOf("POST", "/auth/logins")?.act).toBe("host_exec_and_auth")
    expect(httpReservedActOf("POST", "/auth/logins/login_1/input")?.act).toBe("host_exec_and_auth")
    expect(httpReservedActOf("DELETE", "/auth/logins/login_1")?.act).toBe("host_exec_and_auth")
  })
})
