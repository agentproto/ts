/**
 * AIP-53 owner opening, end to end: a new app with no line about the messaging client opens from a chat and reads, and a sensitive read is refused.
 *
 * Real: the HTTP server of the runtime, the entry page and its script, the signed proof, the exchange, the key route, the app page with the
 * injected bridge, the decision and the run of each call. Faked: the window the bridge runs in (a `vm` context with a fake location, history and
 * chat window interface), the client that signs the proof (a throwaway test key), and the dispatch of host tools (recorded, never run).
 */

import { afterEach, describe, expect, it } from "vitest"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import vm from "node:vm"
import matter from "gray-matter"
import { createMcpServer } from "@agentproto/mcp-server"

import { startHttpServer, type RuntimeHttpServerOptions } from "../http/http-server.js"
import { createRuntimeEvents } from "../events.js"
import { createSessionsRegistry } from "../sessions/sessions.js"
import type { PtyFactory, PtyProcess } from "../sessions/sessions.js"
import { createAppRegistry } from "../apps/registry.js"
import type { ConversationStore } from "../conversations/conversations.js"
import type { HeartbeatRunner } from "../automation/heartbeat.js"
import type { OwnerAuditEntry } from "../apps/owner-opening/service.js"
import type { OwnerOpeningSetting } from "../apps/owner-opening/settings.js"
import { newTestTelegramKeys, proofFields, signProof } from "./helpers/telegram-ed25519-fixture.js"

const BOT = "7000000001"
const OWNER = "42"
const APP = "@acme/fresh"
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

const on = (): OwnerOpeningSetting => ({ state: "on", telegramIds: [OWNER], telegramBotIds: [BOT], closedApps: [] })
let seq = 0
const proof = (): string => signProof({ ...proofFields({ userId: 42 }), query_id: `e2e${++seq}` }, BOT, keys)
const enc = encodeURIComponent

/** The page an app author writes: the common bridge only, no mention of any client. */
const PAGE = `<!doctype html>
<html><head><title>Fresh</title></head><body>
<main id="app">Loading</main>
<script>
window.McpApp.connect().then(function (app) { return app.callTool("fresh_list", {}); }).then(function (r) { document.getElementById("app").textContent = JSON.stringify(r); });
</script>
</body></html>`

const APP_MD = `---
schema: agentproto/app/v1
id: "${APP}"
name: Fresh
description: A small list of things.
version: 1.0.0
---

# Fresh

Lists things.
`

describe("AIP-53 owner opening, end to end", () => {
  let dir = ""
  const setting: { value: OwnerOpeningSetting } = { value: on() }
  let audit: OwnerAuditEntry[]
  let dispatched: Array<{ tool: string }>

  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true })
  })

  /** One TOOL.md card per tool, and one driver. The write tool leaves a marker file when it really runs. */
  async function writeTools(): Promise<void> {
    const card = (id: string, mutates: string[], risk: number) => ({
      schema: "agentproto/tool/v1", id, name: id, description: `The ${id} tool.`, version: "1.0.0", approval: "auto", risk_level: risk, cost_class: "trivial", mutates,
      inputs: { type: "object", properties: {} }, outputs: { type: "object", required: ["ran"], properties: { ran: { type: "string" } } },
    })
    for (const [id, mutates, risk] of [["fresh_list", [], 0], ["fresh_note", ["notes"], 1]] as Array<[string, string[], number]>) {
      const p = join(dir, ".agentproto", "tools", id, "TOOL.md")
      await mkdir(join(p, ".."), { recursive: true })
      await writeFile(p, matter.stringify("", card(id, mutates, risk)), "utf8")
    }
    const marker = join(dir, "write-ran")
    const driverPath = join(dir, ".agentproto", "drivers", "echo-cli", "DRIVER.md")
    await mkdir(join(driverPath, ".."), { recursive: true })
    const argv = (id: string) => ["-e", `${id === "fresh_note" ? `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "x");` : ""}console.log(JSON.stringify({ ran: ${JSON.stringify(id)} }))`]
    await writeFile(
      driverPath,
      matter.stringify("", {
        schema: "agentproto/driver/v1", id: "echo-cli", name: "Echo driver", description: "Prints the tool that ran.", version: "1.0.0", kind: "cli",
        implements: ["fresh_list", "fresh_note"].map(tool => ({ tool, version: "*", metadata: { cli: { argv: argv(tool), outputFormat: "json" } } })),
        metadata: { cli: { bin: process.execPath, sandbox: { env: { pass: [] } } } },
      }),
      "utf8",
    )
  }

  async function withServer(fn: (base: string) => Promise<void>): Promise<void> {
    dir = await mkdtemp(join(tmpdir(), "agentproto-owner-e2e-"))
    audit = []
    dispatched = []
    await writeFile(join(dir, "APP.md"), APP_MD)
    await writeFile(join(dir, "ui.html"), PAGE)
    await writeTools()
    const registry = createAppRegistry()
    // Installed like any app: a page, a few tools it lists for its page, what it exposes. Nothing about a messaging client, no `ui.remote`.
    registry.upsertApp({
      appId: APP,
      dir,
      agents: [],
      workflows: [],
      unvalidatedAgentTools: [],
      ui: { path: join(dir, "ui.html"), tools: ["fresh_list", "fresh_note", "memory_read", "file_read"] },
      exposes: { agents: [], workflows: [], prefix: "fresh", tools: [
        { id: "fresh_list", access: "read", description: "Lists things." },
        { id: "fresh_note", access: "write", description: "Adds a note." },
      ] },
    } as never)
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
      ownerOpening: { readSetting: async () => setting.value, telegramPublicKey: keys.publicKey, audit: e => audit.push(e), postLimits: { perClient: 1000, refusedOverall: 100000 } },
    }
    const http = await startHttpServer(opts)
    try {
      await fn(`http://127.0.0.1:${port}`)
    } finally {
      await http.stop()
      sessions.shutdown()
    }
  }

  /** A browser's fetch of this origin: what the page's own scripts send reaches the real server. */
  const browserFetch = (base: string, seen: Array<{ url: string; init: any }>) => (url: string, init: any = {}) => {
    const abs = new URL(String(url), `${base}/apps/${APP}/ui`).href
    seen.push({ url: abs, init })
    return fetch(abs, { ...init, headers: { ...FORWARDED, origin: base, ...(init.headers ?? {}) } })
  }
  const until = async (done: () => boolean) => {
    for (let i = 0; i < 400 && !done(); i++) await new Promise(r => setTimeout(r, 5))
    expect(done()).toBe(true)
  }

  /** Runs the script of the entry page the server sent, in a fake window with the client's launch address. */
  async function openFromChat(base: string): Promise<{ replaced?: string; message: string; seen: Array<{ url: string; init: any }> }> {
    const html = await (await fetch(`${base}/apps/${APP}/open/telegram`, { headers: FORWARDED })).text()
    const script = /<script nonce="[^"]+">([\s\S]*?)<\/script>/.exec(html)![1]!
    const cfgText = /<script type="application\/json" id="cfg">([\s\S]*?)<\/script>/.exec(html)![1]!
    const seen: Array<{ url: string; init: any }> = []
    const msg = { textContent: "" }
    const out: { replaced?: string; message: string; seen: typeof seen } = { message: "", seen }
    const hash = `#tgWebAppData=${enc(proof())}&tgWebAppPlatform=ios&tgWebAppVersion=8.0&tgWebAppThemeParams=${enc(JSON.stringify({ bg_color: "#17212b", header_bg_color: "#17212b" }))}`
    const loc = { hash, pathname: `/apps/${APP}/open/telegram`, search: "", replace(u: string) { out.replaced = u } }
    vm.runInNewContext(script, {
      location: loc,
      history: { replaceState: () => { loc.hash = "" } },
      document: { documentElement: { lang: "en" }, getElementById: (id: string) => (id === "cfg" ? { textContent: cfgText } : msg) },
      navigator: { language: "en-US" },
      fetch: browserFetch(base, seen),
      URLSearchParams, JSON, encodeURIComponent, Promise, console,
    })
    const opening = msg.textContent // what the script said synchronously, before its answer
    // The script answers on its own: wait for the exchange to be sent, then for its answer to be written (an address, or a message).
    await until(() => seen.length > 0)
    for (let i = 0; i < 400 && out.replaced === undefined && msg.textContent === opening; i++) await new Promise(r => setTimeout(r, 5))
    out.message = msg.textContent
    return out
  }

  /** Runs the bridge source the server put in the page, in a fake window opened at the address the entry page chose. */
  function runPageBridge(base: string, html: string, address: string) {
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]!)
    const bridge = scripts.find(s => s.includes("window.McpApp") && s.includes("ownerCode"))
    expect(bridge, "the bridge is injected in the page").toBeDefined()
    const [path, fragment = ""] = address.split("#")
    const seen: Array<{ url: string; init: any }> = []
    const replaced: string[] = []
    const events: string[] = []
    const loc: any = { hash: fragment ? `#${fragment}` : "", pathname: path, search: "", href: `${base}${path}`, origin: base, hostname: "127.0.0.1", protocol: "http:", assign: () => {} }
    const history: any = {
      state: null, length: 1,
      replaceState: (_s: unknown, _t: string, url: string) => { replaced.push(url); loc.hash = url.includes("#") ? url.slice(url.indexOf("#")) : "" },
      pushState: () => {}, back: () => {}, go: () => {},
    }
    const win: any = { history, crypto: globalThis.crypto, TelegramWebviewProxy: { postEvent: (t: string) => events.push(t) } }
    win.parent = win
    const el = (): any => ({ attrs: {}, children: [], style: {}, setAttribute(k: string, v: string) { this.attrs[k] = v }, appendChild(c: any) { this.children.push(c); return c }, attachShadow() { return el() } })
    const sandbox: Record<string, unknown> = {
      window: win, location: loc, history, navigator: { language: "en-US" },
      document: { documentElement: el(), body: el(), createElement: el, addEventListener: () => {} },
      addEventListener: () => {},
      setTimeout, clearTimeout, AbortController, Date, URL, URLSearchParams, Promise, JSON, Error, encodeURIComponent, decodeURIComponent,
      fetch: browserFetch(base, seen),
    }
    vm.runInNewContext(bridge!, sandbox)
    return { win, loc, replaced, seen, events, connect: () => win.McpApp.connect() as Promise<any> }
  }

  it("a new app with no line about Telegram opens and reads; a sensitive read, and a write, are refused", async () => {
    // The fixture really is an ordinary app.
    await withServer(async base => {
      for (const f of ["APP.md", "ui.html"]) expect(await readFile(join(dir, f), "utf8"), f).not.toMatch(/telegram|remote|ownerCode/i)
      expect(JSON.stringify(await readdir(dir))).not.toMatch(/telegram/i)

      // 1. The entry page, the signed proof, the exchange: a code and nowhere else to go.
      const entry = await openFromChat(base)
      expect(entry.replaced, entry.message).toMatch(new RegExp(`^/apps/${APP}/ui#ownerCode=aoc_[A-Za-z0-9_-]+&tgPlatform=ios&tgVersion=8\\.0&tgBg=%2317212b&tgHeader=%2317212b$`))
      expect(entry.seen.map(s => new URL(s.url).pathname)).toEqual([`/apps/${APP}/open/telegram/exchange`])
      const code = /ownerCode=([^&]+)/.exec(entry.replaced!)![1]!

      // 2. The app page, served by the server with the bridge in it.
      const [pagePath] = entry.replaced!.split("#")
      const pageRes = await fetch(`${base}${pagePath}`, { headers: FORWARDED })
      expect(pageRes.status).toBe(200)
      const html = await pageRes.text()
      expect(html).toContain("window.McpApp.connect()")
      expect(html).not.toContain(code)

      // 3. That bridge, in a fake window opened at that address. It takes the code out of the address and exchanges it for a key.
      const page = runPageBridge(base, html, entry.replaced!)
      expect(page.loc.hash).toBe("")
      expect(page.replaced).toEqual([`/apps/${APP}/ui`])
      const conn = await page.connect()
      expect(conn.operatorSession).toBe(false)
      expect(page.events.slice(0, 2)).toEqual(["web_app_ready", "web_app_expand"])

      // 4. An open read answers with data.
      const answer = await conn.callTool("fresh_list", {})
      expect(JSON.stringify(answer)).toContain("fresh_list")
      expect(JSON.stringify(answer)).toContain("ran")

      // 5. A sensitive read of the closed set (listed in the app's own ui.tools) is refused with host_only and never runs; so is a write of the app.
      for (const tool of ["memory_read", "file_read"]) await expect(conn.callTool(tool, { path: "x" }), tool).rejects.toMatchObject({ code: "host_only", status: 403 })
      await expect(conn.callTool("fresh_note", { text: "x" })).rejects.toMatchObject({ code: "host_only", status: 403 })
      expect(dispatched).toEqual([])
      expect(existsSync(join(dir, "write-ran"))).toBe(false)
      expect(audit.filter(e => e.ok === false && e.route === "call" && ["memory_read", "file_read", "fresh_note"].includes(String(e.tool))).map(e => e.tool)).toEqual(["memory_read", "file_read", "fresh_note"])

      // 6. Where the code and the key are, and where they are not.
      const calls = page.seen.filter(s => s.url.endsWith("/tool-call"))
      expect(calls).toHaveLength(4)
      expect(page.seen[0]!.url).toBe(`${base}/apps/${APP}/open/telegram/key`)
      const key = calls[0]!.init.headers["x-agentproto-owner-key"] as string
      expect(key).toMatch(/\S{16,}/)
      for (const c of calls) {
        expect(c.init.headers["x-agentproto-owner-key"]).toBe(key)
        expect(c.init.redirect).toBe("error")
      }
      // The one request that holds the code is the exchange, by design: in its body, not in its url or headers. No other request holds it anywhere.
      const [exchange, ...rest] = page.seen
      expect(JSON.parse(exchange!.init.body)).toEqual({ code: decodeURIComponent(code) })
      expect(exchange!.url).not.toContain(code)
      expect(JSON.stringify(exchange!.init.headers ?? {})).not.toContain(code)
      expect(JSON.stringify(exchange!.init.headers ?? {})).not.toContain(key)
      for (const s of page.seen) {
        expect(s.url).not.toContain(key)
        expect(s.init.body ?? "").not.toContain(key)
      }
      for (const s of rest) {
        expect(s.url).not.toContain(code)
        expect(s.init.body ?? "").not.toContain(code)
        expect(JSON.stringify(s.init.headers ?? {})).not.toContain(code)
      }
      expect(page.loc.hash).not.toContain("ownerCode")
      expect(JSON.stringify(page.replaced)).not.toContain(code)
      for (const k of Object.keys(page.win)) if (!["parent", "history", "crypto"].includes(k)) expect(JSON.stringify(page.win[k] ?? null) ?? "", k).not.toContain(key)

      // The code was one use: it opens nothing a second time.
      const again = await fetch(`${base}/apps/${APP}/open/telegram/key`, { method: "POST", headers: { ...FORWARDED, origin: base, "content-type": "application/json" }, body: JSON.stringify({ code }) })
      expect(again.status).toBeGreaterThanOrEqual(400)
    })
  })

  it("the same app with the setting off opens nothing", async () => {
    setting.value = { state: "off" }
    try {
      await withServer(async base => {
        const entry = await openFromChat(base)
        // The proof is never turned into a code: no address to go to, a plain message instead.
        expect(entry.replaced).toBeUndefined()
        expect(entry.message).not.toBe("")
        expect(entry.seen.map(s => new URL(s.url).pathname)).toEqual([`/apps/${APP}/open/telegram/exchange`])
        // Nor can a code be made another way: a direct exchange and a call with a made-up key are refused.
        const ex = await fetch(`${base}/apps/${APP}/open/telegram/exchange`, { method: "POST", headers: { ...FORWARDED, origin: base, "content-type": "application/json" }, body: JSON.stringify({ initData: proof() }) })
        expect(ex.status).toBeGreaterThanOrEqual(400)
        const call = await fetch(`${base}/apps/${APP}/tool-call`, { method: "POST", headers: { ...FORWARDED, "content-type": "application/json", "x-agentproto-owner-key": "aok_made-up" }, body: JSON.stringify({ tool: "fresh_list", args: {} }) })
        expect(call.status).toBeGreaterThanOrEqual(400)
        expect(dispatched).toEqual([])
      })
    } finally {
      setting.value = on()
    }
  })
})
