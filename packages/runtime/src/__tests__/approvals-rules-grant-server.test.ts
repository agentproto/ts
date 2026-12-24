/**
 * The rules panel's read grant through the real daemon server, with the real edge defaults (the approvals panel on its own host), in a temporary
 * home. Every value is invented.
 */
import { mkdtempSync, rmSync } from "node:fs"
import { createServer, request } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createMcpServer } from "@agentproto/mcp-server"

import { CONFIG_FILE_PATH } from "../config/config.js"
import { mintAppLinkSessionToken, resetAppLinkSigningKeyCacheForTests } from "../apps/link-token.js"
import { labelOfApp } from "../apps/isolated/settings.js"
import { APP_CALL_TOKEN_HEADER } from "../approvals/app-calls/tokens.js"
import { createApprovalsEngine, type ApprovalsEngine } from "../approvals/engine.js"
import { GRANT_CODE_TTL_MS, GRANT_TOKEN_TTL_MS, resetRulesGrantsForTests } from "../approvals/rules-read/grants.js"
import { RULES_GRANT_CODE_HEADER, RULES_GRANT_HEADER } from "../approvals/rules-read/route.js"
import { UI_CARD_CHANNEL, WEB_CLICK_CHANNEL } from "../approvals/registry.js"
import type { HeartbeatRunner } from "../automation/heartbeat.js"
import type { ConversationStore } from "../conversations/conversations.js"
import { createRuntimeEvents } from "../events.js"
import { startHttpServer } from "../http/http-server.js"
import { ensureOperatorCredentialFile, operatorCredentialHeaders } from "../operator-proof/client.js"
import { createSessionEventBus } from "../sessions/event-bus.js"
import { createSessionsRegistry } from "../sessions/sessions.js"

const PANEL = "@agentproto/approvals"
const BEARER = "test-operator-bearer"
const GRANT = "/approvals/rules/grant"
const RULES = "/approvals/rules"
const PREVIEW = "/approvals/rules/preview?agent=drafter&target=app%3Acrm%2Fsend_mail"

let home: string
let engine: ApprovalsEngine
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "approvals-rules-grant-"))
  vi.stubEnv("AGENTPROTO_HOME", home)
  resetRulesGrantsForTests()
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  engine?.dispose()
  rmSync(home, { recursive: true, force: true })
})

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const srv = createServer()
    srv.once("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as AddressInfo).port
      srv.close(() => resolve(port))
    })
  })
const conversations = (): ConversationStore => ({ async open() {}, async appendTurn() {}, async read() { return { meta: {} as never, turns: [] } }, async list() { return [] }, pathFor: (id: string) => id })
const heartbeat = (): HeartbeatRunner => ({ start() {}, stop() {}, async fireNow() {} })

interface Answer { status: number; headers: Record<string, string | string[] | undefined>; body: string }
interface Rig {
  port: number
  /** A call to the usual host, or to the panel's own host when `panel` is set (with what a browser sends there). */
  call(path: string, init?: { method?: string; headers?: Record<string, string>; panel?: boolean; host?: string }): Promise<Answer>
  /** The operator's proof for one request, signed for the loopback address. */
  proof(path: string, method?: string): Record<string, string>
  mint(): Promise<string>
}

async function withServer(fn: (rig: Rig) => Promise<void>, over: { appLinkKeyPath?: string } = {}): Promise<void> {
  // The configuration the routes read is the temporary home's, never the machine's: the path is worked out at each call from the variable stubbed above.
  expect(CONFIG_FILE_PATH().startsWith(home)).toBe(true)
  const registry = createSessionsRegistry({ persist: false, transcriptDir: join(home, "sessions") })
  engine = createApprovalsEngine({ homeDir: join(home, "approvals"), sessionEvents: createSessionEventBus(), channels: [UI_CARD_CHANNEL, WEB_CLICK_CHANNEL] })
  const port = await freePort()
  const http = await startHttpServer({
    port,
    auth: { mode: "bearer", token: BEARER },
    ...(over.appLinkKeyPath ? { appLinkKeyPath: over.appLinkKeyPath } : {}),
    token: "test-daemon-token",
    mcpServerFactory: async () => (await createMcpServer({ specs: [], name: "main", version: "0" })).server,
    conversations: conversations(),
    events: createRuntimeEvents(),
    heartbeat: heartbeat(),
    sessions: registry,
    meta: { workspace: process.cwd(), registered: [] },
    approvals: engine,
    approvalsWebOrigins: [],
  })
  const call: Rig["call"] = (path, init = {}) => new Promise((resolve, reject) => {
    const host = init.host ?? (init.panel ? `${labelOfApp(PANEL)}.localhost:${port}` : `127.0.0.1:${port}`)
    const req = request({ host: "127.0.0.1", port, path, method: init.method ?? "GET", headers: { host, ...(init.panel ? { "sec-fetch-site": "same-origin" } : {}), ...(init.headers ?? {}) } }, res => {
      let body = ""
      res.on("data", c => (body += c))
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }))
    })
    req.on("error", reject)
    req.end()
  })
  const proof: Rig["proof"] = (path, method = "GET") => {
    ensureOperatorCredentialFile()
    const signed = operatorCredentialHeaders({ url: `http://127.0.0.1:${port}${path}`, method, env: {} })
    expect(Object.keys(signed).length, `a proof was signed for ${path}`).toBeGreaterThan(0)
    return signed
  }
  const mint = async (): Promise<string> => {
    const a = await call(GRANT, { method: "POST", headers: { ...proof(GRANT, "POST"), authorization: `Bearer ${BEARER}` } })
    expect(a.status, a.body).toBe(200)
    return (JSON.parse(a.body) as { code: string }).code
  }
  try {
    await fn({ port, call, proof, mint })
  } finally {
    await http.stop()
    registry.shutdown()
  }
}

const withCode = (code: string) => ({ headers: { [RULES_GRANT_CODE_HEADER]: code }, panel: true })
const withToken = (token: string, path = RULES) => ({ path, init: { headers: { [RULES_GRANT_HEADER]: token }, panel: true } })
const tokenOf = (a: Answer): string => {
  const t = a.headers[RULES_GRANT_HEADER]
  if (typeof t !== "string") throw new Error(`no token on the answer: ${a.status} ${a.body}`)
  return t
}
const errorOf = (a: Answer): string | undefined => { try { return (JSON.parse(a.body) as { error?: string }).error } catch { return undefined } }

describe("the code route, through the daemon", () => {
  it("gives a code against the operator's proof, with no-store", async () => {
    await withServer(async rig => {
      const a = await rig.call(GRANT, { method: "POST", headers: { ...rig.proof(GRANT, "POST"), authorization: `Bearer ${BEARER}` } })
      expect(a.status, a.body).toBe(200)
      expect(a.headers["cache-control"]).toBe("no-store")
      expect(JSON.parse(a.body)).toMatchObject({ ok: true, expiresInSeconds: 60 })
    })
  })

  it("refuses everything that is not the operator's proof, and an operator's proof that carries an Origin or an app call token", async () => {
    await withServer(async rig => {
      const bearer = { authorization: `Bearer ${BEARER}` }
      const signed = { ...rig.proof(GRANT, "POST"), ...bearer }
      const table: Array<[string, { method?: string; headers?: Record<string, string>; host?: string }]> = [
        // Anonymous callers are served as the operator by default (`anonymousOperator` is `allow`): not by this route.
        ["no proof, daemon token only", { method: "POST", headers: bearer }],
        ["a proof for another path", { method: "POST", headers: { ...rig.proof(RULES, "POST"), ...bearer } }],
        ["a proof for another method", { method: "POST", headers: { ...rig.proof(GRANT, "GET"), ...bearer } }],
        ["an operator proof and an Origin", { method: "POST", headers: { ...signed, origin: `http://127.0.0.1:${rig.port}` } }],
        ["an operator proof and a foreign Origin", { method: "POST", headers: { ...signed, origin: "http://evil.example" } }],
        ["an operator proof and an app call token", { method: "POST", headers: { ...signed, [APP_CALL_TOKEN_HEADER]: "x" } }],
        ["a claimed session", { method: "POST", headers: { ...bearer, "x-agentproto-session-id": "sess_x" } }],
      ]
      for (const [name, init] of table) {
        const a = await rig.call(GRANT, init)
        expect(a.status, `${name}: ${a.body}`).toBeGreaterThanOrEqual(401)
        expect(a.status, name).toBeLessThan(500)
        expect(a.body, name).not.toMatch(/arc_/)
      }
      // The same proof is a GET for another route of the daemon: this one is POST only.
      expect((await rig.call(GRANT, { method: "GET", headers: { ...rig.proof(GRANT, "GET"), ...bearer } })).status).toBe(405)
      // The table above is not refusing everything: a fresh proof of the same request gets its code.
      expect((await rig.call(GRANT, { method: "POST", headers: { ...rig.proof(GRANT, "POST"), ...bearer } })).status).toBe(200)
    })
  })

  it("refuses a real link-session token, even from the tunnel, and gives no code", async () => {
    const keyPath = join(home, "app_link_hmac")
    try {
      await withServer(async rig => {
        const link = mintAppLinkSessionToken({ appId: "@acme/browser", claims: { approvalId: "apr_missing", telegramUserId: "4242" }, ttlMs: 60_000, keyPath }).token
        const attempts: Array<Record<string, string>> = [
          { authorization: `Bearer ${link}`, "x-forwarded-for": "203.0.113.7" },
          { authorization: `Bearer ${link}` },
        ]
        for (const headers of attempts) {
          const a = await rig.call(GRANT, { method: "POST", headers })
          expect(a.status, JSON.stringify(Object.keys(headers))).toBeGreaterThanOrEqual(401)
          expect(a.status).toBeLessThan(500)
          expect(a.body).not.toMatch(/arc_/)
        }
        // Nothing was given to the link: the operator's own request still gets its code.
        expect((await rig.call(GRANT, { method: "POST", headers: { ...rig.proof(GRANT, "POST"), authorization: `Bearer ${BEARER}` } })).status).toBe(200)
      }, { appLinkKeyPath: keyPath })
    } finally {
      resetAppLinkSigningKeyCacheForTests()
    }
  })

  it("is not served on the panel's own host, with a browser's headers or any proof", async () => {
    await withServer(async rig => {
      const inits: Array<{ method: string; panel: boolean; headers?: Record<string, string> }> = [{ method: "POST", panel: true }, { method: "POST", panel: true, headers: { origin: `http://${labelOfApp(PANEL)}.localhost:${rig.port}` } }, { method: "GET", panel: true }]
      for (const init of inits) {
        const a = await rig.call(GRANT, init)
        expect(a.status, JSON.stringify(init)).toBe(403)
        expect(a.body).not.toMatch(/arc_/)
      }
    })
  })
})

describe("the rules reads of the panel, with and without a grant", () => {
  it("answers 403 to a read with neither a code nor a token, on both paths, and the inbox is as it was", async () => {
    await withServer(async rig => {
      for (const path of [RULES, PREVIEW]) {
        const a = await rig.call(path, { panel: true })
        expect(a.status, path).toBe(403)
        expect(errorOf(a), path).toBe("grant_required")
        expect(a.headers["cache-control"]).toBe("no-store")
        expect(a.body).not.toContain("crm/send_mail\"")
      }
      const inbox = await rig.call("/approvals/inbox", { panel: true })
      expect(inbox.status).toBe(200)
      expect(inbox.headers[RULES_GRANT_HEADER]).toBeUndefined()
    })
  })

  it("exchanges the code on the first read for a token, which opens both paths; the code is then spent", async () => {
    await withServer(async rig => {
      const code = await rig.mint()
      const first = await rig.call(RULES, withCode(code))
      expect(first.status, first.body).toBe(200)
      expect(first.headers["cache-control"]).toBe("no-store")
      expect(first.headers["x-approvals-grant-ttl"]).toBe("900")
      expect((JSON.parse(first.body) as { ok?: boolean }).ok).toBe(true)
      const token = tokenOf(first)
      expect(token).toMatch(/^art_[A-Za-z0-9_-]{43}$/)
      expect(first.body).not.toContain(token)
      for (const path of [RULES, PREVIEW]) {
        const a = await rig.call(path, withToken(token, path).init)
        expect(a.status, `${path}: ${a.body}`).toBe(200)
        expect(a.headers["cache-control"]).toBe("no-store")
        // A read made with the token gives no token back.
        expect(a.headers[RULES_GRANT_HEADER]).toBeUndefined()
      }
      const again = await rig.call(RULES, withCode(code))
      expect(again.status).toBe(403)
      expect(errorOf(again)).toBe("grant_code_used")
      expect(again.headers[RULES_GRANT_HEADER]).toBeUndefined()
    })
  })

  it("two presentations of one code at once: one gets the rules and the token, the other a 403", async () => {
    await withServer(async rig => {
      const code = await rig.mint()
      const answers = await Promise.all(Array.from({ length: 6 }, () => rig.call(RULES, withCode(code))))
      expect(answers.filter(a => a.status === 200)).toHaveLength(1)
      for (const a of answers.filter(x => x.status !== 200)) {
        expect(a.status).toBe(403)
        expect(errorOf(a)).toBe("grant_code_used")
        expect(a.headers[RULES_GRANT_HEADER]).toBeUndefined()
      }
    })
  })

  it("refuses a late code and a late token with a code of their own, and a made-up one as invalid", async () => {
    await withServer(async rig => {
      // The clock is moved for one call at a time and put back before the next code is made: a late code is swept with every other that is late.
      // It is read when it is moved, after the code or the token exists, so the moved clock always passes the real expiry.
      const at = (ms: number) => { const base = Date.now(); return vi.spyOn(Date, "now").mockReturnValue(base + ms) }
      const late = await rig.mint()
      let now = at(GRANT_CODE_TTL_MS + 1)
      const a = await rig.call(RULES, withCode(late))
      now.mockRestore()
      expect(a.status).toBe(403)
      expect(errorOf(a)).toBe("grant_code_expired")
      expect(a.headers[RULES_GRANT_HEADER]).toBeUndefined()
      const token = tokenOf(await rig.call(RULES, withCode(await rig.mint())))
      expect((await rig.call(RULES, withToken(token).init)).status).toBe(200)
      now = at(GRANT_TOKEN_TTL_MS + 60_000)
      const b = await rig.call(RULES, withToken(token).init)
      now.mockRestore()
      expect(b.status).toBe(403)
      expect(errorOf(b)).toBe("grant_expired")
      for (const bad of [`arc_${"A".repeat(43)}`, "x", ""]) {
        const c = await rig.call(RULES, withCode(bad))
        expect(c.status, bad).toBe(403)
        expect(errorOf(c), bad).toBe("grant_code_invalid")
      }
      const d = await rig.call(RULES, withToken(`art_${"A".repeat(43)}`).init)
      expect(errorOf(d)).toBe("grant_invalid")
    })
  })

  it("takes the code on the rules only: on the preview it is refused without being spent; a code with a token is a bad request", async () => {
    await withServer(async rig => {
      const code = await rig.mint()
      const onPreview = await rig.call(PREVIEW, withCode(code))
      expect(onPreview.status).toBe(403)
      expect(errorOf(onPreview)).toBe("grant_required")
      const token = tokenOf(await rig.call(RULES, withCode(code)))
      const both = await rig.call(RULES, { panel: true, headers: { [RULES_GRANT_HEADER]: token, [RULES_GRANT_CODE_HEADER]: await rig.mint() } })
      expect(both.status).toBe(400)
      expect(both.headers[RULES_GRANT_HEADER]).toBeUndefined()
    })
  })

  it("serves nothing but the two reads with a grant: not another route, not another method, not a read from a foreign origin", async () => {
    await withServer(async rig => {
      const token = tokenOf(await rig.call(RULES, withCode(await rig.mint())))
      const headers = { [RULES_GRANT_HEADER]: token }
      const refused = async (path: string, init: { method?: string; headers?: Record<string, string> }): Promise<boolean> => {
        const a = await rig.call(path, { panel: true, ...init, headers: { ...headers, ...(init.headers ?? {}) } })
        return a.status === 403 && /forbidden_isolated_route|forbidden_origin/.test(a.body)
      }
      for (const p of ["/approvals", "/approvals/rules/", "/approvals/rules/grant", "/approvals/rules/x", "/sessions", "/mcp", `${RULES}/..%2Fsessions`]) expect(await refused(p, {}), p).toBe(true)
      for (const method of ["POST", "PUT", "DELETE", "OPTIONS"]) expect(await refused(RULES, { method }), method).toBe(true)
      expect(await refused(RULES, { headers: { origin: "http://evil.example" } })).toBe(true)
      expect(await refused(RULES, { headers: { "sec-fetch-site": "cross-site" } })).toBe(true)
      // Not on another name of this machine: the token is the panel host's.
      const elsewhere = await rig.call(RULES, { host: `other-0123abcd.localhost:${rig.port}`, headers: { ...headers, "sec-fetch-site": "same-origin" } })
      expect(elsewhere.status).toBe(403)
      expect(elsewhere.body).not.toContain("\"ok\":true")
    })
  })

  it("changes nothing where it is presented elsewhere: the usual host answers as without it, and the inbox stays as it was", async () => {
    await withServer(async rig => {
      const code = await rig.mint()
      const token = tokenOf(await rig.call(RULES, withCode(await rig.mint())))
      const bearer = { authorization: `Bearer ${BEARER}` }
      for (const path of [RULES, PREVIEW]) {
        const bare = await rig.call(path, { headers: bearer })
        const extras: Array<Record<string, string>> = [{ [RULES_GRANT_HEADER]: token }, { [RULES_GRANT_CODE_HEADER]: code }, { [RULES_GRANT_HEADER]: token, [RULES_GRANT_CODE_HEADER]: code }]
        for (const extra of extras) {
          const a = await rig.call(path, { headers: { ...bearer, ...extra } })
          expect(a.status, path).toBe(403)
          expect(a.body, path).toBe(bare.body)
          expect(a.headers[RULES_GRANT_HEADER]).toBeUndefined()
        }
      }
      // The code was not spent by those: it still gives its token on the panel's host.
      expect((await rig.call(RULES, withCode(code))).status).toBe(200)
      // The operator's proof on the usual host keeps working, with or without a grant header, and gives no token.
      const operatorExtras: Array<Record<string, string>> = [{}, { [RULES_GRANT_HEADER]: "art_x" }]
      for (const extra of operatorExtras) {
        const a = await rig.call(RULES, { headers: { ...rig.proof(RULES), ...bearer, ...extra } })
        expect(a.status, a.body).toBe(200)
        expect(a.headers[RULES_GRANT_HEADER]).toBeUndefined()
      }
      // The inbox, on the panel's host, answers the same with the token and without.
      const without = await rig.call("/approvals/inbox", { panel: true })
      const withIt = await rig.call("/approvals/inbox", { panel: true, headers: { [RULES_GRANT_HEADER]: token } })
      expect(withIt.status).toBe(without.status)
      expect(withIt.body).toBe(without.body)
    })
  })

  it("puts neither the code nor the token in a log line", async () => {
    const lines: string[] = []
    const take = (...a: unknown[]) => { lines.push(a.map(String).join(" ")) }
    for (const m of ["log", "info", "warn", "error", "debug"] as const) vi.spyOn(console, m).mockImplementation(take)
    const out = vi.spyOn(process.stdout, "write").mockImplementation(((c: unknown) => { lines.push(String(c)); return true }) as never)
    const err = vi.spyOn(process.stderr, "write").mockImplementation(((c: unknown) => { lines.push(String(c)); return true }) as never)
    let code = ""
    let token = ""
    await withServer(async rig => {
      code = await rig.mint()
      token = tokenOf(await rig.call(RULES, withCode(code)))
      await rig.call(RULES, withCode(code))
      await rig.call(RULES, withToken("art_wrong".padEnd(47, "x")).init)
      await rig.call(PREVIEW, withToken(token, PREVIEW).init)
    })
    out.mockRestore()
    err.mockRestore()
    expect(code).toMatch(/^arc_/)
    expect(token).toMatch(/^art_/)
    const text = lines.join("\n")
    expect(text).not.toContain(code.slice(4))
    expect(text).not.toContain(token.slice(4))
  })
})
