/**
 * AIP-53 owner opening over the real HTTP surface: the entry page, the two POSTs, and the session key on its one route.
 * A forwarded request (`X-Forwarded-For`) reads as one that crossed a tunnel, as in `tunnel-bearer-gate.test.ts`.
 */

import { afterEach, describe, expect, it } from "vitest"
import { createServer, request as httpRequest } from "node:http"
import type { AddressInfo } from "node:net"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import vm from "node:vm"
import { createTunnelClient, createTunnelServer } from "@agentproto/acp/tunnel"
import { createMcpServer } from "@agentproto/mcp-server"

import { startHttpServer, type RuntimeHttpServerOptions } from "../http/http-server.js"
import { createRuntimeEvents } from "../events.js"
import { createSessionsRegistry } from "../sessions/sessions.js"
import type { PtyFactory, PtyProcess } from "../sessions/sessions.js"
import { createAppRegistry, type AppRegistry } from "../apps/registry.js"
import type { ConversationStore } from "../conversations/conversations.js"
import type { HeartbeatRunner } from "../automation/heartbeat.js"
import type { OwnerAuditEntry } from "../apps/owner-opening/service.js"
import type { OwnerOpeningSetting } from "../apps/owner-opening/settings.js"
import { connect } from "./frame-harness.js"
import { newTestTelegramKeys, proofFields, signProof } from "./helpers/telegram-ed25519-fixture.js"

const BOT = "7000000001"
const OWNER = "42"
const A = "@acme/notes"
const B = "@acme/ledger"
const FORWARDED = { "x-forwarded-for": "203.0.113.7" }
const keys = newTestTelegramKeys()

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.once("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as AddressInfo).port
      srv.close(() => resolve(port))
    })
  })
}
const noopConversations = (): ConversationStore => ({ async open() {}, async appendTurn() {}, async read() { return { meta: {} as never, turns: [] } }, async list() { return [] }, pathFor: (id: string) => id })
const noopHeartbeat = (): HeartbeatRunner => ({ start() {}, stop() {}, async fireNow() {} })
async function mcpServerFactory() { return (await createMcpServer({ specs: [], name: "main", version: "0" })).server }
const fakePtyFactory = (): PtyFactory => (): PtyProcess => ({ pid: 1, write: () => {}, resize: () => {}, kill: () => {}, onData: () => {}, onExit: () => {} })

const on = (over: Partial<Extract<OwnerOpeningSetting, { state: "on" }>> = {}): OwnerOpeningSetting => ({ state: "on", telegramIds: [OWNER], telegramBotIds: [BOT], closedApps: [], ...over })

let seq = 0
const proof = (userId = 42): string => signProof({ ...proofFields({ userId }), query_id: `http${++seq}` }, BOT, keys)

describe("AIP-53 owner opening — HTTP surface", () => {
  let dir: string
  let registry: AppRegistry
  const setting: { value: OwnerOpeningSetting } = { value: on() }
  let audit: OwnerAuditEntry[]
  let dispatched: Array<{ tool: string }>

  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true })
  })

  const upsert = (appId: string, extra: Record<string, unknown> = {}) =>
    registry.upsertApp({
      appId,
      dir,
      agents: [],
      workflows: [],
      unvalidatedAgentTools: [],
      ui: { path: join(dir, "ui.html"), tools: ["notes_list"] },
      ...extra,
    } as never)

  async function withServer(fn: (base: string) => Promise<void>, extra: Partial<RuntimeHttpServerOptions> = {}, limits = { perClient: 100, refusedOverall: 100000 }): Promise<void> {
    dir = await mkdtemp(join(tmpdir(), "agentproto-owner-opening-"))
    setting.value = on()
    audit = []
    dispatched = []
    registry = createAppRegistry()
    await writeFile(join(dir, "ui.html"), "<!doctype html><html><body>notes</body></html>")
    upsert(A)
    upsert(B)
    const sessions = createSessionsRegistry({ persist: false, spawnPty: fakePtyFactory() })
    const port = await freePort()
    const opts: RuntimeHttpServerOptions = {
      port,
      auth: { mode: "bearer", token: "tunnel-bearer-secret" },
      mcpServerFactory,
      conversations: noopConversations(),
      events: createRuntimeEvents(),
      heartbeat: noopHeartbeat(),
      meta: { workspace: process.cwd(), registered: [] },
      sessions,
      resolveAgentAdapter: (async () => { throw new Error("not used") }) as never,
      ptyEnabled: true,
      appRegistry: registry,
      appToolCallDeps: { dispatchTool: async (tool: string) => { dispatched.push({ tool }); return { ok: true } } },
      ownerOpening: {
        readSetting: async () => setting.value,
        telegramPublicKey: keys.publicKey,
        audit: e => audit.push(e),
        postLimits: limits,
      },
      ...extra,
    }
    const http = await startHttpServer(opts)
    try {
      await fn(`http://127.0.0.1:${opts.port}`)
    } finally {
      await http.stop()
      sessions.shutdown()
    }
  }

  const enc = encodeURIComponent
  const post = (base: string, path: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(`${base}${path}`, {
      method: "POST",
      headers: { ...FORWARDED, origin: base, "content-type": "application/json", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    })
  const exchange = (base: string, app: string, initData: string) => post(base, `/apps/${app}/open/telegram/exchange`, { initData })
  const redeem = (base: string, app: string, code: string) => post(base, `/apps/${app}/open/telegram/key`, { code })
  const call = (base: string, app: string, key: string, tool = "notes_list", extraPath = "") =>
    fetch(`${base}/apps/${app}/tool-call${extraPath}`, {
      method: "POST",
      headers: { ...FORWARDED, "content-type": "application/json", "x-agentproto-owner-key": key },
      body: JSON.stringify({ tool, args: {} }),
    })
  async function openKey(base: string, app = A): Promise<string> {
    const ex = (await (await exchange(base, app, proof())).json()) as { code: string }
    return ((await (await redeem(base, app, ex.code)).json()) as { key: string }).key
  }
  const handover = (base: string, app: string, key?: string, headers: Record<string, string> = {}) =>
    post(base, `/apps/${app}/open/telegram/handover`, {}, { ...(key === undefined ? {} : { "x-agentproto-owner-key": key }), ...headers })

  describe("the dedicated launcher service", () => {
    const origin = "https://launcher.example.com"
    const token = "A".repeat(43)
    let secretFile: string
    const ownerOpening = {
      readSetting: async () => on({ launcher: { appId: A, origin, credentialFile: secretFile, allowedApps: [B] } }),
      telegramPublicKey: keys.publicKey,
      audit: () => undefined,
    }

    it("requires a loopback service credential and the exact launcher origin, and reserves its host", async () => {
      secretFile = "/missing-launcher-test-credential"
      await withServer(async base => {
        secretFile = join(dir, "launcher.key")
        await writeFile(secretFile, token, { mode: 0o600 })
        const request = (path: string, data: object, headers: Record<string, string>) => fetch(base + path, {
          method: "POST",
          headers: { "content-type": "application/json", ...headers },
          body: JSON.stringify(data),
        })
        const path = "/owner-launcher/exchange"
        const signed = proof()
        const auth = { authorization: `Launcher ${token}` }
        for (const headers of [auth, { ...auth, origin: "https://sibling.example.com" },
          { ...auth, origin, ...FORWARDED }, { origin }]) {
          const denied = await request(path, { proof: signed }, headers)
          expect(denied.status).toBe(403)
          expect(denied.headers.get("access-control-allow-origin")).toBeNull()
        }
        const preflight = await fetch(base + path, { method: "OPTIONS", headers: { origin } })
        expect(preflight.headers.get("access-control-allow-origin")).toBeNull()
        const accepted = await request(path, { proof: signed }, { ...auth, origin })
        expect(accepted.status).toBe(200)
        const { grant } = await accepted.json() as { grant: string }
        const issued = await request("/owner-launcher/launch", { grant, appId: B }, { ...auth, origin })
        expect(issued.status).toBe(200)
        const { url } = await issued.json() as { url: string }
        expect(url).toMatch(/#ownerCode=aoc_[A-Za-z0-9_-]+$/)
        const page = await fetch(url)
        expect(page.status).toBe(200)
        expect((await redeem(base, B, new URL(url).hash.slice("#ownerCode=".length))).status).toBe(200)
        for (const appPath of [`/apps/${B}/ui`, `/apps/${B}/open/telegram`, "/mcp"]) {
          expect((await fetch(base + appPath, { headers: { "x-forwarded-host": "launcher.example.com" } })).status).toBe(421)
        }
        await rm(secretFile)
        expect((await request("/owner-launcher/launch", { grant, appId: B }, { ...auth, origin })).status).toBe(403)
      }, { ownerOpening })
    })

    it("rejects relay-marked requests before authentication or rate limiting", async () => {
      await withServer(async base => {
        secretFile = join(dir, "launcher.key")
        await writeFile(secretFile, token, { mode: 0o600 })
        const path = "/owner-launcher/exchange"
        const body = JSON.stringify({ proof: proof() })
        const headers = { origin, authorization: `Launcher ${token}`, "content-type": "application/json" }
        for (const marker of ["x-agentproto-host-scope", "x-agentproto-public-base"]) {
          const { a, b } = connect()
          const relay = createTunnelServer({
            sink: b,
            authorize: request => request,
            httpInjectHeaders: { [marker]: "0" },
            httpUpstream: base,
          })
          const client = createTunnelClient({ sink: a })
          try {
            await client.ready()
            const response = await client.forwardHttp({ path, method: "POST", headers, body })
            expect(response.status).toBe(403)
            expect(JSON.parse(Buffer.from(response.body).toString())).toEqual({ ok: false, error: "launcher_origin_denied" })
          } finally {
            client.close()
            relay.close()
          }
        }
        for (let attempt = 0; attempt < 2; attempt++) {
          const denied = await fetch(base + path, { method: "POST", headers: { ...headers, origin: "https://sibling.example.com" }, body })
          expect(denied.status).toBe(403)
        }
        expect(audit).toEqual([
          { ok: false, route: "launcher_exchange", reason: "launcher_direct_loopback_required" },
          { ok: false, route: "launcher_exchange", reason: "launcher_origin_denied" },
        ])
        const invalid = await fetch(base + path, { method: "POST", headers: { ...headers, authorization: "Launcher invalid" }, body })
        expect(invalid.status).toBe(403)
        expect((await fetch(base + path, { method: "POST", headers, body })).status).toBe(200)
      }, { ownerOpening: { ...ownerOpening, audit: entry => audit.push(entry), postLimits: { perClient: 1, refusedOverall: 100 } } })
    })

    it.each(["127.0.0.1", "localhost", "app.localhost", "[::ffff:7f00:1]", "192.168.1.1"])(
      "disables the launcher and leaves local routing available for %s",
      async host => {
        const origin = `https://${host}:8443`
        const readSetting = async () => on({ launcher: { appId: A, origin, credentialFile: "/launcher.key", allowedApps: [B] } })
        await withServer(async base => {
          expect((await fetch(base + "/owner-launcher/exchange", { headers: { origin } })).status).toBe(404)
          expect((await fetch(base + "/health", { headers: { "x-forwarded-host": `${host}:8443` } })).status).toBe(200)
          expect((await fetch(base + "/health")).status).toBe(200)
        }, { ownerOpening: { ...ownerOpening, readSetting } })
      },
    )

    it("disables the launcher and reserves its hostname when the public app base conflicts", async () => {
      const previous = process.env.AGENTPROTO_PUBLIC_HTTP_ORIGIN
      process.env.AGENTPROTO_PUBLIC_HTTP_ORIGIN = origin + "/d/test"
      try {
        await withServer(async base => {
          expect((await fetch(base + "/owner-launcher/exchange")).status).toBe(404)
          expect((await fetch(base + "/health")).status).toBe(200)
          expect((await fetch(base + "/health", { headers: { "x-forwarded-host": "launcher.example.com" } })).status).toBe(421)
        }, { ownerOpening })
      } finally {
        if (previous === undefined) delete process.env.AGENTPROTO_PUBLIC_HTTP_ORIGIN
        else process.env.AGENTPROTO_PUBLIC_HTTP_ORIGIN = previous
      }
    })

    it("ignores stopped tunnels and tunnels to another port, and disables the launcher for live tunnels to this port", async () => {
      const port = await freePort()
      const inactive = { targetPort: port, status: "stopped", publicUrl: origin }
      const other = { targetPort: port === 65535 ? port - 1 : port + 1, status: "active", publicUrl: origin }
      for (const conflict of [false, true]) {
        const tunnels = { list: () => [inactive, other, ...(conflict ? [{ ...inactive, status: "active" }] : [])] }
        await withServer(async base => {
          expect((await fetch(base + "/health")).status).toBe(200)
          const res = await fetch(base + "/owner-launcher/exchange", { headers: { origin } })
          expect(res.status).toBe(conflict ? 404 : 405)
        }, { port, ownerOpening, tunnels: tunnels as unknown as RuntimeHttpServerOptions["tunnels"] })
      }
    })
  })

  describe("the entry page", () => {
    it("is public over a tunnel, carries no secret, and does not say whether the app exists", async () => {
      await withServer(async base => {
        const res = await fetch(`${base}/apps/${A}/open/telegram`, { headers: FORWARDED })
        expect(res.status).toBe(200)
        const html = await res.text()
        const unknown = await fetch(`${base}/apps/@acme/not-installed/open/telegram`, { headers: FORWARDED })
        expect(unknown.status).toBe(200)
        expect((await unknown.text()).replace(/@acme\/not-installed/g, A).replace(/nonce-[^'"]+|nonce="[^"]+"/g, "N")).toBe(html.replace(/nonce-[^'"]+|nonce="[^"]+"/g, "N"))
        expect(res.headers.get("cache-control")).toBe("no-store")
        expect(res.headers.get("referrer-policy")).toBe("no-referrer")
        const csp = res.headers.get("content-security-policy")!
        expect(csp).toMatch(/script-src 'nonce-[A-Za-z0-9+/=]+'/)
        expect(csp).toContain("frame-ancestors https://web.telegram.org https://webk.telegram.org https://webz.telegram.org")
        expect(/frame-ancestors[^;]*'self'/.test(csp)).toBe(false)
        expect(/frame-ancestors[^;]*\*/.test(csp)).toBe(false)
        expect(html).not.toMatch(/<script[^>]*\ssrc=/)
        expect(html).not.toContain("telegram-web-app")
        expect(html).not.toMatch(/localStorage|sessionStorage|document\.cookie/)
      })
    })

    it("answers a HEAD without a body, and refuses a page path that breaks the segment rules", async () => {
      await withServer(async base => {
        expect((await fetch(`${base}/apps/${A}/open/telegram/reports/today`, { method: "HEAD", headers: FORWARDED })).status).toBe(200)
        // (`..` itself is judged by `parseOpenSubpath`'s own test: a client folds it away before the request leaves.)
        for (const bad of ["a%2fb", "a%2e%2e", "assets", "a/b/c/d/e", "manifest.json", "icons", "tool-call"]) {
          const res = await fetch(`${base}/apps/${A}/open/telegram/${bad}`, { headers: FORWARDED })
          expect(res.status, bad).toBe(400)
        }
      })
    })

    it("sends the page to the app's own screen, below `ui`, with its sub-path", async () => {
      await withServer(async base => {
        const html = await (await fetch(`${base}/apps/${A}/open/telegram/reports/today`, { headers: FORWARDED })).text()
        const cfg = JSON.parse(/<script type="application\/json" id="cfg">([\s\S]*?)<\/script>/.exec(html)![1]!)
        expect(cfg).toEqual({ exchange: `/apps/${A}/open/telegram/exchange`, key: `/apps/${A}/open/telegram/key`, app: `/apps/${A}/ui/reports/today` })
      })
    })

    it("reads the proof from the fragment, erases it before anything else, stores nothing, and leaves only the code in the address", async () => {
      await withServer(async base => {
        const html = await (await fetch(`${base}/apps/${A}/open/telegram`, { headers: FORWARDED })).text()
        const script = /<script nonce="[^"]+">([\s\S]*?)<\/script>/.exec(html)![1]!
        const cfgText = /<script type="application\/json" id="cfg">([\s\S]*?)<\/script>/.exec(html)![1]!
        const initData = proof()
        const run = async (hash: string, reply: () => Promise<unknown>, language = "en-US") => {
          const seen: Array<{ url: string; body: string; hashAtCall: string }> = []
          const loc = { hash, pathname: `/apps/${A}/open/telegram`, search: "", replaced: undefined as string | undefined, replace(u: string) { this.replaced = u } }
          const msg = { textContent: "" }
          const documentElement = { lang: "en" }
          const ctx: Record<string, unknown> = {
            location: loc,
            history: { replaceState: (_s: unknown, _t: string, url: string) => { loc.hash = ""; expect(url).toBe(`/apps/${A}/open/telegram`) } },
            document: { documentElement, getElementById: (id: string) => (id === "cfg" ? { textContent: cfgText } : msg) },
            navigator: { language },
            fetch: (url: string, init: { body: string }) => { seen.push({ url, body: init.body, hashAtCall: loc.hash }); return reply() },
            URLSearchParams, JSON, encodeURIComponent, Promise, console,
          }
          // A script that touched a store would throw here.
          for (const name of ["localStorage", "sessionStorage", "indexedDB", "caches"]) Object.defineProperty(ctx, name, { get() { throw new Error(`the page touched ${name}`) } })
          vm.runInNewContext(script, ctx)
          await new Promise(r => setTimeout(r, 5))
          return { seen, loc, msg, documentElement }
        }
        const ok = await run(`#tgWebAppData=${enc(initData)}&tgWebAppVersion=8`, async () => ({ status: 200, json: async () => ({ ok: true, code: "aoc_abc-123" }) }))
        expect(ok.seen).toHaveLength(1)
        expect(ok.seen[0]!.hashAtCall).toBe("") // erased before the request left
        expect(ok.seen[0]!.url).toBe(`/apps/${A}/open/telegram/exchange`)
        expect(JSON.parse(ok.seen[0]!.body)).toEqual({ initData })
        expect(ok.loc.hash).toBe("")
        expect(ok.loc.replaced).toBe(`/apps/${A}/ui#ownerCode=aoc_abc-123&tgVersion=8`)
        expect(ok.loc.replaced).not.toContain(enc(initData))
        expect(ok.loc.replaced).not.toContain("signature")
        expect(ok.loc.replaced).not.toContain("tgWebAppData")

        // Launch facts: the valid ones travel on, a hostile or unknown one never does, and the proof, user and hash never do.
        const theme = enc(JSON.stringify({ bg_color: "#17212B", header_bg_color: "red", text_color: "#ffffff", hash: "x" }))
        const facts = await run(`#tgWebAppData=${enc(initData)}&tgWebAppPlatform=ios&tgWebAppVersion=8.0&tgWebAppThemeParams=${theme}&tgWebAppUser=x&other=1`, async () => ({ status: 200, json: async () => ({ ok: true, code: "aoc_c" }) }))
        expect(facts.loc.replaced).toBe(`/apps/${A}/ui#ownerCode=aoc_c&tgPlatform=ios&tgVersion=8.0&tgBg=%2317212b`)
        const hostile = await run(`#tgWebAppData=${enc(initData)}&tgWebAppPlatform=${enc("ios&ownerCode=x")}&tgWebAppVersion=${enc("8.0<script>")}&tgWebAppThemeParams=not-json`, async () => ({ status: 200, json: async () => ({ ok: true, code: "aoc_d" }) }))
        expect(hostile.loc.replaced).toBe(`/apps/${A}/ui#ownerCode=aoc_d`)

        const fr = await run("", async () => { throw new Error("must not call") }, "fr-CA")
        expect(fr.documentElement.lang).toBe("fr")
        expect(fr.msg.textContent).toBe("Ouvrez cette page depuis la discussion dans Telegram.")
        const frDown = await run(`#tgWebAppData=${enc(initData)}`, async () => { throw new Error("network") }, "fr")
        expect(frDown.msg.textContent).toBe("L'hôte ne répond pas. Réessayez dans un instant.")
        const en = await run("", async () => { throw new Error("must not call") }, "de-DE")
        expect(en.documentElement.lang).toBe("en")

        const noProof = await run("", async () => { throw new Error("must not call") })
        expect(noProof.seen).toHaveLength(0)
        expect(noProof.msg.textContent).toBe("Open this page from the chat in Telegram.")
        const other = await run("#tgWebAppVersion=8", async () => { throw new Error("must not call") })
        expect(other.msg.textContent).toBe("Open this page from the chat in Telegram.")

        const words: Array<[number, unknown, string]> = [
          [403, { error: "no_access" }, "This Telegram account has no access to this app."],
          [404, { error: "app_unknown" }, "This app is not installed on the host."],
          [403, { error: "app_refused" }, "This app cannot be opened from a chat."],
          [401, { error: "proof_invalid" }, "This opening could not be verified. Open the app again from the chat."],
          [429, { error: "rate_limited" }, "Too many attempts. Wait a minute, then open the app again from the chat."],
          [502, "not json", "The host did not answer. Try again in a moment."],
        ]
        for (const [status, body, text] of words) {
          const r = await run(`#tgWebAppData=${enc(initData)}`, async () => ({ status, json: async () => { if (typeof body === "string") throw new Error("x"); return body } }))
          expect(r.loc.replaced, text).toBeUndefined()
          expect(r.msg.textContent).toBe(text)
        }
        const down = await run(`#tgWebAppData=${enc(initData)}`, async () => { throw new Error("network") })
        expect(down.msg.textContent).toBe("The host did not answer. Try again in a moment.")
      })
    })
  })

  describe("proof to code to key", () => {
    it("opens for the owner over a tunnel with no bearer, and the key reaches only the tool-call route, which opens none of these tools", async () => {
      await withServer(async base => {
        const ex = await exchange(base, A, proof())
        expect(ex.status).toBe(200)
        expect(ex.headers.get("cache-control")).toBe("no-store")
        const { code } = (await ex.json()) as { code: string }
        const k = await redeem(base, A, code)
        expect(k.status).toBe(200)
        const { key, exp } = (await k.json()) as { key: string; exp: number }
        expect(exp * 1000 - Date.now()).toBeLessThanOrEqual(12 * 3600_000)
        const res = await call(base, A, key)
        expect(res.status).toBe(403)
        expect(await res.json()).toEqual({ ok: false, error: "host_only" })
        expect(dispatched).toEqual([])
        // A tool that exists, one that does not, a meta-call: none is dispatched.
        for (const tool of ["notes_list", "app_tool_call", "config_set", "nope"]) expect(((await (await call(base, A, key, tool)).json()) as { error: string }).error).toBe("host_only")
        expect(dispatched).toEqual([])
      })
    })

    it("refuses a module role call under the key, whatever the slot and role: ui.remote opens tools of the app, never a slot", async () => {
      await withServer(async base => {
        const key = await openKey(base)
        const res = await fetch(`${base}/apps/${A}/tool-call`, {
          method: "POST",
          headers: { ...FORWARDED, "content-type": "application/json", "x-agentproto-owner-key": key },
          body: JSON.stringify({ moduleRole: { slot: "video-type", role: "projects" }, args: {}, requestId: "r1" }),
        })
        expect(res.status).toBe(403)
        expect(((await res.json()) as { error: string }).error).toBe("host_only")
        expect(dispatched).toEqual([])
      })
    })

    it("uses the key on a cross-app call without dispatching anything", async () => {
      await withServer(async base => {
        const key = await openKey(base)
        const res = await call(base, A, key, "notes_list", `?crossApp=${enc(B)}`)
        expect(res.status).toBe(403)
        expect(((await res.json()) as { error: string }).error).toBe("host_only")
        expect(dispatched).toEqual([])
      })
    })

    it("refuses a reused code, a code of another app, and a key on another app", async () => {
      await withServer(async base => {
        const ex = (await (await exchange(base, A, proof())).json()) as { code: string }
        expect((await redeem(base, B, ex.code)).status).toBe(401)
        expect((await redeem(base, A, ex.code)).status).toBe(401)
        const ex2 = (await (await exchange(base, A, proof())).json()) as { code: string }
        const key = ((await (await redeem(base, A, ex2.code)).json()) as { key: string }).key
        expect((await redeem(base, A, ex2.code)).status).toBe(401)
        // On another app, over a tunnel the gate itself does not let it through; on this machine the route names it.
        expect((await call(base, B, key)).status).toBe(401)
        const local = await fetch(`${base}/apps/${B}/tool-call`, { method: "POST", headers: { "content-type": "application/json", "x-agentproto-owner-key": key }, body: JSON.stringify({ tool: "notes_list" }) })
        expect(local.status).toBe(403)
        expect(((await local.json()) as { error: string }).error).toBe("owner_key_wrong_app")
        expect(dispatched).toEqual([])
      })
    })

    it("refuses a forged, old, future and wrong-bot proof, and another account", async () => {
      await withServer(async base => {
        const fresh = proof()
        const forged = new URLSearchParams(fresh)
        forged.set("signature", Buffer.alloc(64, 3).toString("base64url"))
        const old = signProof({ ...proofFields({ authDate: Math.floor(Date.now() / 1000) - 400 }), query_id: "old" }, BOT, keys)
        const future = signProof({ ...proofFields({ authDate: Math.floor(Date.now() / 1000) + 400 }), query_id: "future" }, BOT, keys)
        const otherBot = signProof({ ...proofFields(), query_id: "bot" }, "7000000009", keys)
        for (const initData of [forged.toString(), old, future, otherBot, "garbage"]) {
          const res = await exchange(base, A, initData)
          expect(res.status).toBe(401)
          expect(((await res.json()) as { error: string }).error).toBe("proof_invalid")
        }
        const stranger = await exchange(base, A, proof(77))
        expect(stranger.status).toBe(403)
        expect(((await stranger.json()) as { error: string }).error).toBe("no_access")
        const strangerUnknown = await exchange(base, "@acme/not-installed", proof(77))
        expect(((await strangerUnknown.json()) as { error: string }).error).toBe("no_access")
      })
    })

    it("tells an unknown app from a refused one only after the proof is accepted", async () => {
      await withServer(async base => {
        const unknown = await exchange(base, "@acme/not-installed", proof())
        expect([unknown.status, ((await unknown.json()) as { error: string }).error]).toEqual([404, "app_unknown"])
        setting.value = on({ closedApps: [A] })
        const closed = await exchange(base, A, proof())
        expect([closed.status, ((await closed.json()) as { error: string }).error]).toEqual([403, "app_refused"])
        setting.value = on()
        upsert(A, { access: { remote: false } })
        const noRemote = await exchange(base, A, proof())
        expect([noRemote.status, ((await noRemote.json()) as { error: string }).error]).toEqual([403, "app_refused"])
      })
    })

    it("binds a proof to the first app", async () => {
      await withServer(async base => {
        const p = proof()
        expect((await exchange(base, A, p)).status).toBe(200)
        expect((await exchange(base, A, p)).status).toBe(200)
        const other = await exchange(base, B, p)
        expect([other.status, ((await other.json()) as { error: string }).error]).toEqual([403, "proof_bound"])
      })
    })

    it("cuts a key that is live when the owner is removed, the switch goes off, the app is closed or access.remote becomes false", async () => {
      const cases: Array<[string, () => void]> = [
        ["owner removed", () => { setting.value = on({ telegramIds: ["1"] }) }],
        ["switch off", () => { setting.value = { state: "off" } }],
        ["app closed", () => { setting.value = on({ closedApps: [A] }) }],
        ["access.remote false", () => { upsert(A, { access: { remote: false } }) }],
      ]
      for (const [name, change] of cases) {
        await withServer(async base => {
          const key = await openKey(base)
          expect(((await (await call(base, A, key)).json()) as { error: string }).error, `${name}: before`).toBe("host_only")
          change()
          const res = await call(base, A, key)
          expect(res.status, name).toBe(403)
          expect(((await res.json()) as { error: string }).error, name).toBe("owner_access_withdrawn")
          expect(dispatched).toEqual([])
        })
      }
    })

    it("answers an unknown key with the code of an expired session, over a tunnel as on this machine", async () => {
      await withServer(async base => {
        const fake = `aok_${"z".repeat(43)}`
        // Over a tunnel the gate does not know the key and asks for the bearer; on this machine the route answers for the key.
        expect((await call(base, A, fake)).status).toBe(401)
        const local = await fetch(`${base}/apps/${A}/tool-call`, { method: "POST", headers: { "content-type": "application/json", "x-agentproto-owner-key": fake }, body: "{}" })
        expect([local.status, ((await local.json()) as { error: string }).error]).toEqual([401, "owner_key_expired"])
      })
    })

    it("refuses an oversized body, a non-JSON one, a missing or foreign origin, and a wrong shape", async () => {
      await withServer(async base => {
        const path = `/apps/${A}/open/telegram/exchange`
        expect((await post(base, path, "x".repeat(20 * 1024))).status).toBe(413)
        expect((await post(base, path, { initData: "x" }, { "content-type": "text/plain" })).status).toBe(415)
        expect((await post(base, path, { initData: "x" }, { origin: "https://evil.example" })).status).toBe(403)
        const noOrigin = await fetch(`${base}${path}`, { method: "POST", headers: { ...FORWARDED, "content-type": "application/json" }, body: JSON.stringify({ initData: "x" }) })
        expect(noOrigin.status).toBe(403)
        expect((await post(base, path, { initData: 5 })).status).toBe(400)
        expect((await post(base, path, "[1]")).status).toBe(400)
        expect((await post(base, `/apps/${A}/open/telegram/key`, { code: 5 })).status).toBe(400)
        expect((await post(base, `/apps/${A}/open/telegram/key`, "x".repeat(20 * 1024))).status).toBe(413)
        // Every refusal is audited, and none holds what was sent.
        expect(audit.length).toBeGreaterThanOrEqual(8)
        expect(JSON.stringify(audit)).not.toContain("xxxxxxxx")
      })
    })

    it("limits the POSTs per client, by the address the tunnel reports and not by what the caller writes", async () => {
      await withServer(async base => {
        const path = `/apps/${A}/open/telegram/exchange`
        const statuses: number[] = []
        for (let i = 0; i < 5; i++) statuses.push((await post(base, path, { initData: "garbage" })).status)
        expect(statuses).toEqual([401, 401, 401, 429, 429])
        expect((await post(base, path, { initData: "garbage" })).headers.get("retry-after")).toBe("60")
        // Another client (the tunnel's connecting address) has its own budget.
        expect((await post(base, path, { initData: "garbage" }, { "cf-connecting-ip": "198.51.100.9" })).status).toBe(401)
        // A spoofed first `x-forwarded-for` value buys nothing: the last one is the tunnel's.
        for (const spoof of ["1.1.1.1", "2.2.2.2", "3.3.3.3"]) {
          expect((await post(base, path, { initData: "garbage" }, { "x-forwarded-for": `${spoof}, 203.0.113.7` })).status).toBe(429)
        }
      }, {}, { perClient: 3, refusedOverall: 100000 })
    })

    it("after a flood of refused requests from many clients, a valid listed proof still opens", async () => {
      await withServer(async base => {
        const path = `/apps/${A}/open/telegram/exchange`
        for (let i = 0; i < 40; i++) await post(base, path, { initData: "garbage" }, { "cf-connecting-ip": `198.51.100.${i + 1}` })
        // The overall budget for refusals (5) is spent: more refusals are a plain 429 ...
        const more = await post(base, path, { initData: "garbage" }, { "cf-connecting-ip": "198.51.100.200" })
        expect(more.status).toBe(429)
        // ... and a valid proof, from a client of its own, is not turned away.
        const ok = await post(base, path, { initData: proof() }, { "cf-connecting-ip": "192.0.2.10" })
        expect(ok.status).toBe(200)
        const { code } = (await ok.json()) as { code: string }
        expect((await post(base, `/apps/${A}/open/telegram/key`, { code }, { "cf-connecting-ip": "192.0.2.10" })).status).toBe(200)
      }, {}, { perClient: 10, refusedOverall: 5 })
    })

    it("does not limit the static page overall, and audits the client's address, one rate_limited line per client", async () => {
      await withServer(async base => {
        for (let i = 0; i < 150; i++) expect((await fetch(`${base}/apps/${A}/open/telegram`, { headers: { "cf-connecting-ip": `198.51.100.${(i % 250) + 1}` } })).status).toBe(200)
        const path = `/apps/${A}/open/telegram/exchange`
        for (let i = 0; i < 10; i++) await post(base, path, { initData: "garbage" }, { "cf-connecting-ip": "198.51.100.77" })
        const limited = audit.filter(e => e.reason === "rate_limited")
        expect(limited).toHaveLength(1)
        expect(limited[0]!.ip).toBe("198.51.100.77")
        expect(audit.every(e => e.ip === undefined || e.ip === "198.51.100.77" || e.ip === "203.0.113.7" || /^198\.51\.100\./.test(e.ip))).toBe(true)
      }, {}, { perClient: 2, refusedOverall: 100000 })
    })

    it("caps the refusal lines and says how many were left out; openings are always written", async () => {
      await withServer(async base => {
        const path = `/apps/${A}/open/telegram/exchange`
        for (let i = 0; i < 90; i++) await post(base, path, { initData: "garbage" }, { "cf-connecting-ip": `198.51.100.${(i % 200) + 1}` })
        expect(audit.filter(e => !e.ok)).toHaveLength(60)
        const ok = await post(base, path, { initData: proof() }, { "cf-connecting-ip": "192.0.2.10" })
        expect(ok.status).toBe(200)
        expect(audit.at(-1)).toMatchObject({ ok: true, route: "exchange", ip: "192.0.2.10" })
      }, {}, { perClient: 100, refusedOverall: 100000 })
    })

    it("refuses an isolated app on every route of the owner opening", async () => {
      await withServer(async base => {
        const get = await fetch(`${base}/apps/${A}/open/telegram`)
        expect(get.status).toBe(403)
        const ex = await fetch(`${base}/apps/${A}/open/telegram/exchange`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ initData: proof() }) })
        expect(ex.status).toBe(403)
        const tunnel = await fetch(`${base}/apps/${A}/open/telegram`, { headers: FORWARDED })
        expect(tunnel.status).toBe(403)
      }, { appIsolation: { setting: { state: "ok", ids: [A] }, known: id => id === A || id === B } })
    })
  })

  describe("the key is a kind of its own", () => {
    it("opens no other route, as a header, a bearer or a token in the address", async () => {
      await withServer(async base => {
        const key = await openKey(base)
        const routes: Array<[string, string]> = [
          ["GET", "/sessions"], ["POST", "/sessions"], ["GET", "/approvals"], ["POST", "/approvals/x/decision/telegram"],
          ["GET", "/config"], ["POST", "/mcp"], ["GET", `/apps/${A}/external-blob?path=/etc/hosts`],
          ["POST", `/apps/${B}/tool-call`], ["GET", "/sessions/none/events"],
          ["POST", `/apps/${A}/open/telegram`], ["PUT", `/apps/${A}/open/telegram/exchange`], ["DELETE", `/apps/${A}/open/telegram/key`],
        ]
        for (const [method, path] of routes) {
          for (const how of ["header", "bearer", "query"] as const) {
            const url = `${base}${path}${how === "query" ? `${path.includes("?") ? "&" : "?"}token=${key}` : ""}`
            const headers: Record<string, string> = { ...FORWARDED, "content-type": "application/json", ...(how === "header" ? { "x-agentproto-owner-key": key } : how === "bearer" ? { authorization: `Bearer ${key}` } : {}) }
            const res = await fetch(url, { method, headers, ...(method === "GET" ? {} : { body: "{}" }) })
            expect(res.status, `${method} ${path} (${how})`).toBe(401)
          }
        }
        expect(dispatched).toEqual([])
      })
    })

    it("a live key reaches nothing through an odd spelling of the tool-call path", async () => {
      await withServer(async base => {
        const key = await openKey(base)
        for (const path of [`/apps/${A}/x/tool-call`, `/apps/${enc(A)}/x/tool-call`, `/apps//acme/notes/tool-call`, `//apps/${A}/tool-call`, `/apps/${A}//tool-call`, `/apps/${A}/tool-call/`, `/apps/${A}/tool-call/x`, `/apps/${A}%2Ftool-call`, `/apps/${enc(A)}%2Ftool-call`, `/apps/${A}/ui/../tool-call`, `/apps/@acme%2fnotes/tool-call`]) {
          const res = await fetch(`${base}${path}`, { method: "POST", headers: { ...FORWARDED, "content-type": "application/json", "x-agentproto-owner-key": key }, body: JSON.stringify({ tool: "notes_list" }) })
          // Over a tunnel the gate asks for the bearer; at worst the route itself answers host_only. Never a tool.
          expect([401, 403, 404], path).toContain(res.status)
          if (res.status === 403) expect(((await res.json()) as { error: string }).error, path).toBe("host_only")
        }
        expect(dispatched).toEqual([])
      })
    })

    it("does not upgrade a WebSocket", async () => {
      await withServer(async base => {
        const key = await openKey(base)
        const url = new URL(base)
        const outcome = await new Promise<string>(resolve => {
          const req = httpRequest({
            host: url.hostname, port: url.port, path: "/sessions/none/pty", method: "GET",
            headers: { ...FORWARDED, connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==", "x-agentproto-owner-key": key },
          })
          req.on("upgrade", (_res, socket) => { socket.destroy(); resolve("upgraded") })
          req.on("response", res => { res.resume(); resolve(`status ${res.statusCode}`) })
          req.on("error", () => resolve("closed"))
          req.end()
        })
        expect(outcome).not.toBe("upgraded")
        expect(["status 401", "closed"]).toContain(outcome)
      })
    })

    it("is not a link-session token, a device token or the operator bearer: a key never passes as one, and none passes as a key", async () => {
      await withServer(async base => {
        const key = await openKey(base)
        // As the daemon bearer, on a route that takes it.
        expect((await fetch(`${base}/sessions`, { headers: { ...FORWARDED, authorization: "Bearer tunnel-bearer-secret" } })).status).toBe(200)
        expect((await fetch(`${base}/sessions`, { headers: { ...FORWARDED, authorization: `Bearer ${key}` } })).status).toBe(401)
        // The bearer in the key's header is no key.
        const res = await fetch(`${base}/apps/${A}/tool-call`, { method: "POST", headers: { ...FORWARDED, "content-type": "application/json", "x-agentproto-owner-key": "tunnel-bearer-secret" }, body: JSON.stringify({ tool: "notes_list" }) })
        expect(res.status).toBe(401)
        expect(dispatched).toEqual([])
      })
    })
  })

  describe("moving to another page of the same app (handover)", () => {
    it("gives a single-use code for the same app, redeems it for a new key, keeps the old key valid, and refuses a second use, another app and a wrong-app key", async () => {
      await withServer(async base => {
        const key = await openKey(base, A)
        expect(((await (await call(base, A, key)).json()) as { error: string }).error).toBe("host_only")
        const h = await handover(base, A, key)
        expect(h.status).toBe(200)
        expect(h.headers.get("cache-control")).toBe("no-store")
        const { code, exp, appId } = (await h.json()) as { code: string; exp: number; appId: string }
        expect(code).toMatch(/^aoc_[A-Za-z0-9_-]{43}$/)
        expect(appId).toBe(A)
        expect(exp * 1000 - Date.now()).toBeLessThanOrEqual(30_000)
        // The old key stays valid until its own end.
        expect(((await (await call(base, A, key)).json()) as { error: string }).error).toBe("host_only")
        const redeemed = await redeem(base, A, code)
        expect(redeemed.status).toBe(200)
        const newKey = ((await redeemed.json()) as { key: string }).key
        expect(newKey).not.toBe(key)
        expect(((await (await call(base, A, newKey)).json()) as { error: string }).error).toBe("host_only")
        // Single use: the same code again is refused.
        expect((await redeem(base, A, code)).status).toBe(401)
        // A code of A used on B is refused and burned.
        const h2 = (await (await handover(base, A, key)).json()) as { code: string }
        expect((await redeem(base, B, h2.code)).status).toBe(401)
        expect((await redeem(base, A, h2.code)).status).toBe(401)
        // Another app's key cannot ask for a code of A.
        const keyB = await openKey(base, B)
        const wrong = await handover(base, A, keyB)
        expect([wrong.status, ((await wrong.json()) as { error: string }).error]).toEqual([403, "owner_key_wrong_app"])
        // The audit holds fixed words, never a code or a key.
        expect(audit.some(e => e.ok && e.route === "handover" && e.appId === A && e.telegramUserId === OWNER && e.ip === "203.0.113.7")).toBe(true)
        const text = JSON.stringify(audit)
        expect(text).not.toContain(code)
        expect(text).not.toContain(h2.code)
        expect(text).not.toContain(key)
        expect(text).not.toContain(newKey)
      })
    })

    it("refuses no key, an app-link token, a device token, an agent session's claim, and the key as a bearer", async () => {
      await withServer(async base => {
        const key = await openKey(base, A)
        const cases: Array<[string, Record<string, string>]> = [
          ["no key", {}],
          ["app-link token", { authorization: `Bearer ${"eyJ2IjoxfQ"}.${"a".repeat(64)}` }],
          ["device token", { authorization: `Bearer dvt_${"a".repeat(43)}` }],
          ["agent session claim", { "x-agentproto-caller-session-id": "sess_test", "x-agentproto-session-token": "st_value" }],
          ["owner key as bearer", { authorization: `Bearer ${key}` }],
        ]
        for (const [name, headers] of cases) {
          const res = await handover(base, A, undefined, headers)
          expect(res.status, name).toBe(401)
          expect(((await res.json()) as { error: string }).error, name).toBe("owner_key_expired")
        }
        expect(audit.some(e => e.reason === "owner_key_expired")).toBe(true)
        expect(JSON.stringify(audit)).not.toContain(key)
      })
    })

    it("refuses a withdrawn account and a closed app, at the handover and again between the handover and the redeem", async () => {
      await withServer(async base => {
        const key = await openKey(base, A)
        // Closed at the handover: refused.
        setting.value = on({ closedApps: [A] })
        const closedHandover = await handover(base, A, key)
        expect([closedHandover.status, ((await closedHandover.json()) as { error: string }).error]).toEqual([403, "owner_access_withdrawn"])
        // Account withdrawn between the handover and the redeem: refused.
        setting.value = on()
        const h = (await (await handover(base, A, key)).json()) as { code: string }
        setting.value = on({ telegramIds: ["1"] })
        const withdrawn = await redeem(base, A, h.code)
        expect([withdrawn.status, ((await withdrawn.json()) as { error: string }).error]).toEqual([403, "access_withdrawn"])
        // App closed between the handover and the redeem: refused.
        setting.value = on()
        const h2 = (await (await handover(base, A, key)).json()) as { code: string }
        setting.value = on({ closedApps: [A] })
        const closedRedeem = await redeem(base, A, h2.code)
        expect([closedRedeem.status, ((await closedRedeem.json()) as { error: string }).error]).toEqual([403, "access_withdrawn"])
      })
    })
  })

  describe("the public exemptions", () => {
    it("are the owner opening's routes and no more over a tunnel", async () => {
      await withServer(async base => {
        expect((await fetch(`${base}/apps/${A}/open/telegram`, { headers: FORWARDED })).status).toBe(200)
        expect((await post(base, `/apps/${A}/open/telegram/exchange`, { initData: "x" })).status).toBe(401)
        expect(((await (await post(base, `/apps/${A}/open/telegram/key`, { code: "x" })).json()) as { error: string }).error).toBe("code_invalid")
        const overTunnel = await handover(base, A)
        expect([overTunnel.status, ((await overTunnel.json()) as { error: string }).error]).toEqual([401, "owner_key_expired"])
        for (const [method, path] of [["POST", `/apps/${A}/open/telegram`], ["POST", `/apps/${A}/open/telegram/other`], ["PUT", `/apps/${A}/open/telegram/key`], ["GET", `/apps/${A}/open/other`], ["GET", `/apps/${A}/open`]] as const) {
          const res = await fetch(`${base}${path}`, { method, headers: FORWARDED, ...(method === "GET" ? {} : { body: "{}" }) })
          expect([method, path, res.status]).toEqual([method, path, 401])
        }
      })
    })
  })
})
