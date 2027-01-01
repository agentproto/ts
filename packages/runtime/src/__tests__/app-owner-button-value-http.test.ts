/**
 * AIP-53 owner opening, the button value: the session link and imported tools need a key opened from the host's own button. Real: the HTTP
 * server, the mint, exchange, key, session-link, tool-call and launcher routes, and the operator proof. Faked: the client that signs the
 * Telegram proof (a throwaway test key), the session records and the dispatch of tools (recorded).
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import vm from "node:vm"
import { createMcpServer } from "@agentproto/mcp-server"

import { startHttpServer, type RuntimeHttpServerOptions } from "../http/http-server.js"
import { createRuntimeEvents } from "../events.js"
import { createSessionsRegistry } from "../sessions/sessions.js"
import type { PtyFactory, PtyProcess } from "../sessions/sessions.js"
import { createAppRegistry } from "../apps/registry.js"
import { initDataRoot } from "../apps/data-markers.js"
import { mintAppLinkSessionToken, mintAppLinkToken, resetAppLinkSigningKeyCacheForTests } from "../apps/link-token.js"
import { checkButtonValue, mintButtonValue } from "../apps/owner-opening/button-value.js"
import { readOwnerOpeningSetting, type OwnerOpeningSetting } from "../apps/owner-opening/settings.js"
import type { OwnerAuditEntry } from "../apps/owner-opening/service.js"
import { generateOperatorCredential, operatorCredentialHeaders } from "../operator-proof/client.js"
import { ensureOperatorCredential } from "../permissions/proof-gate.js"
import type { ConversationStore } from "../conversations/conversations.js"
import type { HeartbeatRunner } from "../automation/heartbeat.js"
import { newTestTelegramKeys, proofFields, signProof } from "./helpers/telegram-ed25519-fixture.js"
import { testButtonValue } from "./helpers/owner-button-fixture.js"

const BOT = "7000000001"
const BOT_2 = "7000000002"
const SC = "@agentproto/session-chat"
const OTHER = "@acme/gouts"
const IMPORTED = "imported:media/list"
const LAUNCHER_ORIGIN = "https://launcher.example.test"
const FORWARDED = { "x-forwarded-for": "203.0.113.7" }
const keys = newTestTelegramKeys()
const enc = encodeURIComponent
let seq = 0
const proof = (bot = BOT, userId = 42): string => signProof({ ...proofFields({ userId }), query_id: `bv${++seq}` }, bot, keys)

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
const noopConversations = (): ConversationStore => ({ async open() {}, async appendTurn() {}, async read() { return { meta: {} as never, turns: [] } }, async list() { return [] }, pathFor: (id: string) => id }) as never
const noopHeartbeat = (): HeartbeatRunner => ({ start() {}, stop() {}, async fireNow() {} })
async function mcpServerFactory() { return (await createMcpServer({ specs: [], name: "main", version: "0" })).server }
const fakePtyFactory = (): PtyFactory => (): PtyProcess => ({ pid: 1, write: () => {}, resize: () => {}, kill: () => {}, onData: () => {}, onExit: () => {} })

describe("AIP-53 owner opening: the button value", () => {
  let home = ""
  let dir = ""
  let base = ""
  let stop: () => Promise<void>
  let epoch = 0
  let ownerIds: string[] = []
  let off = false
  let credentialFile = ""
  const launcherSecret = Buffer.alloc(32, 7).toString("base64url")
  let audit: OwnerAuditEntry[] = []
  let dispatched: string[] = []
  /** Everything the daemon put on its event bus (the request log among it). */
  let events: unknown[] = []
  const savedHome = process.env.AGENTPROTO_HOME

  const setting = async (): Promise<OwnerOpeningSetting> =>
    readOwnerOpeningSetting({
      ownerOpening: {
        enabled: !off,
        telegramIds: ownerIds,
        telegramBotIds: [BOT, BOT_2],
        closedApps: ["@acme/closed"],
        buttonEpoch: epoch,
        importedOpen: { [SC]: { alias: "media", tools: ["list"] } },
        launcher: { appId: OTHER, origin: LAUNCHER_ORIGIN, credentialFile, allowedApps: [SC] },
      },
    })

  async function start(): Promise<void> {
    const registry = createAppRegistry()
    const ui = { path: join(dir, "ui.html") }
    registry.upsertApp({
      appId: SC, dir, agents: [], workflows: [], unvalidatedAgentTools: [],
      ui: { ...ui, tools: ["session_list", "agent_prompt", IMPORTED], toolScope: { agent_prompt: { sessionId: "$link.sessionId" } } },
    } as never)
    for (const appId of [OTHER, "@acme/closed"]) registry.upsertApp({ appId, dir, agents: [], workflows: [], unvalidatedAgentTools: [], ui: { ...ui, tools: ["session_list"] } } as never)
    const sessions = createSessionsRegistry({ persist: false, spawnPty: fakePtyFactory() })
    const port = await freePort()
    const bus = createRuntimeEvents()
    const emit = bus.emit.bind(bus)
    bus.emit = event => { events.push(event); emit(event) }
    const opts: RuntimeHttpServerOptions = {
      port,
      auth: { mode: "bearer", token: "tunnel-bearer-secret" },
      mcpServerFactory,
      conversations: noopConversations(),
      events: bus,
      heartbeat: noopHeartbeat(),
      meta: { workspace: process.cwd(), registered: [] },
      sessions,
      resolveAgentAdapter: (async () => { throw new Error("not used") }) as never,
      ptyEnabled: true,
      appRegistry: registry,
      appLinkKeyPath: join(dir, "app_link_hmac"),
      appToolCallDeps: {
        dispatchTool: async (tool: string) => { dispatched.push(tool); return { ok: true } },
        callImportedTool: async (_a: string, tool: string) => { dispatched.push(`imported:${tool}`); return { ok: true } },
      },
      ownerOpening: {
        readSetting: setting,
        telegramPublicKey: keys.publicKey,
        audit: e => audit.push(e),
        sessions: { get: (id: string) => (id === "sess_agent" ? { kind: "agent-cli" } : undefined) },
        postLimits: { perClient: 1000, refusedOverall: 1000, sessionLinkPerClient: 1000 },
      },
    }
    const http = await startHttpServer(opts)
    base = `http://127.0.0.1:${port}`
    stop = async () => {
      await http.stop()
      sessions.shutdown()
    }
  }

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "agentproto-owner-button-"))
    home = join(dir, "home")
    await mkdir(home, { recursive: true })
    process.env.AGENTPROTO_HOME = home
    initDataRoot(join(home, "app-data"))
    await writeFile(join(dir, "ui.html"), "<!doctype html><html><body></body></html>")
    await writeFile(join(home, "imported-mcps.json"), JSON.stringify({ version: 1, imports: [{ id: "media", alias: "media", addedAt: "2026-01-01T00:00:00.000Z", appId: SC, snapshot: { id: "media", type: "stdio", command: "x", args: [] } }] }))
    credentialFile = join(dir, "launcher.key")
    await writeFile(credentialFile, launcherSecret)
    await chmod(credentialFile, 0o600)
    await ensureOperatorCredential()
    epoch = 0
    ownerIds = ["42", "43"]
    off = false
    audit = []
    dispatched = []
    events = []
    await start()
  })

  afterEach(async () => {
    await stop()
    if (savedHome === undefined) delete process.env.AGENTPROTO_HOME
    else process.env.AGENTPROTO_HOME = savedHome
    await rm(dir, { recursive: true, force: true })
    resetAppLinkSigningKeyCacheForTests()
  })

  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(`${base}${path}`, { method: "POST", headers: { ...FORWARDED, origin: base, "content-type": "application/json", ...headers }, body: JSON.stringify(body) })
  const exchange = (body: Record<string, unknown>, app = SC) => post(`/apps/${enc(app)}/open/telegram/exchange`, { initData: proof(), ...body })
  const redeem = async (code: string, app = SC): Promise<string> => ((await (await post(`/apps/${enc(app)}/open/telegram/key`, { code })).json()) as { key: string }).key
  const openKey = async (body: Record<string, unknown> = {}): Promise<string> => redeem(((await (await exchange(body)).json()) as { code: string }).code)
  const sessionLink = (key: string) => post(`/apps/${enc(SC)}/open/telegram/session-link`, { sessionId: "sess_agent" }, { "x-agentproto-owner-key": key })
  const call = (key: string, tool: string) => post(`/apps/${enc(SC)}/tool-call`, { tool, args: {} }, { "x-agentproto-owner-key": key })

  const MINT = "/owner-opening/button-value"
  const mintBody = { appId: SC, accountId: "42", botId: BOT, ttlSeconds: 3600 }
  /** The call the operator's own tools make: no `Origin`, direct, the proof bound to this body. */
  const mint = (body: unknown = mintBody, headers: Record<string, string> = {}, proofHeaders?: Record<string, string>) => {
    const text = JSON.stringify(body)
    const signed = proofHeaders ?? operatorCredentialHeaders({ url: `${base}${MINT}`, method: "POST", body: text, env: {} })
    return fetch(`${base}${MINT}`, { method: "POST", headers: { "content-type": "application/json", ...signed, ...headers }, body: text })
  }
  const minted = async (body: Record<string, unknown> = {}): Promise<string> => ((await (await mint({ ...mintBody, ...body })).json()) as { value: string }).value

  it("a proof alone: the key and the reads work; the session link and an imported call are refused and nothing is dispatched", async () => {
    const key = await openKey()
    expect((await call(key, "session_list")).status).toBe(200)
    expect(dispatched).toEqual(["session_list"])
    const link = await sessionLink(key)
    expect(link.status).toBe(403)
    expect(await link.json()).toEqual({ ok: false, error: "button_required" })
    const imported = await call(key, IMPORTED)
    expect(imported.status).toBe(403)
    expect(await imported.json()).toEqual({ ok: false, error: "host_only" })
    expect(dispatched).toEqual(["session_list"])
  })

  it("the same chain with a value the operator minted works to the end", async () => {
    const res = await mint()
    expect(res.status).toBe(200)
    const out = (await res.json()) as { value: string; param: string; exp: number; appId: string }
    expect(out).toMatchObject({ param: "button", appId: SC })
    expect(out.exp - Math.floor(Date.now() / 1000)).toBeLessThanOrEqual(3600)
    const key = await openKey({ button: out.value })
    expect((await call(key, IMPORTED)).status).toBe(200)
    const link = await sessionLink(key)
    expect(link.status).toBe(200)
    const { token } = (await link.json()) as { token: string }
    const prompt = await post(`/apps/${enc(SC)}/tool-call`, { tool: "agent_prompt", args: { sessionId: "sess_agent", prompt: "hi" } }, { authorization: `Bearer ${token}` })
    expect(prompt.status).toBe(200)
    expect(dispatched).toEqual(["imported:list", "agent_prompt"])
  })

  it("refuses a value that is not exactly this app's, account's, bot's and epoch's", async () => {
    const good = await minted()
    const [prefix, payload, mac] = good.split(".") as [string, string, string]
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Record<string, unknown>
    const resigned = (over: Record<string, unknown>) => `${prefix}.${Buffer.from(JSON.stringify({ ...claims, ...over })).toString("base64url")}.${mac}`
    const now = Math.floor(Date.now() / 1000)
    const link = mintAppLinkToken({ appId: SC, claims: { telegramUserId: "42" }, ttlMs: 60_000, keyPath: join(dir, "app_link_hmac") }).token
    const session = mintAppLinkSessionToken({ appId: SC, claims: { sessionId: "sess_agent" }, ttlMs: 60_000, keyPath: join(dir, "app_link_hmac") }).token
    const bad: Record<string, unknown> = {
      otherApp: await minted({ appId: OTHER }),
      otherAccount: await minted({ accountId: "43" }),
      otherBot: await minted({ botId: BOT_2 }),
      otherEpoch: testButtonValue(SC, { epoch: 1 }),
      expired: testButtonValue(SC, { exp: now - 1 }),
      tooLong: testButtonValue(SC, { exp: now + 31 * 24 * 3600 }),
      altered: resigned({ exp: now + 7200 }),
      alteredMac: `${good.slice(0, -1)}${good.endsWith("0") ? "1" : "0"}`,
      trailing: `${good}00`,
      otherKey: testButtonValue(SC, {}, join(dir, "another_key")),
      linkToken: link,
      sessionToken: session,
      blank: "",
      duplicated: [good, good],
      nothing: null,
      number: 1,
    }
    for (const [name, value] of Object.entries(bad)) {
      const res = await exchange({ button: value })
      expect(res.status, name).toBe(403)
      expect(await res.json(), name).toEqual({ ok: false, error: "button_invalid" })
    }
    // Untouched, it still works: the refusals above are about the values, and burnt nothing.
    const initData = proof()
    expect((await post(`/apps/${enc(SC)}/open/telegram/exchange`, { initData, button: "x" })).status).toBe(403)
    expect((await post(`/apps/${enc(SC)}/open/telegram/exchange`, { initData, button: good })).status).toBe(200)
  })

  it("a value of another purpose is not a button value even under the button key", async () => {
    const good = await minted()
    const hex = (await readFile(join(home, "keys", "owner_button_hmac"), "utf8")).trim()
    const { createHmac } = await import("node:crypto")
    const payload = good.split(".")[1]!
    const plain = `obv1.${payload}.${createHmac("sha256", Buffer.from(hex, "hex")).update(payload).digest("hex")}`
    expect(checkButtonValue(plain, { app: SC, account: "42", bot: BOT, epoch: 0 }, Date.now())).toEqual({ ok: false, reason: "signature" })
    expect(checkButtonValue(good, { app: SC, account: "42", bot: BOT, epoch: 0 }, Date.now())).toEqual({ ok: true })
  })

  it("raising the epoch withdraws the values and what a marked key could do", async () => {
    const value = await minted()
    const key = await openKey({ button: value })
    const { token } = (await (await sessionLink(key)).json()) as { token: string }
    epoch = 1
    expect((await exchange({ button: value })).status).toBe(403)
    expect((await call(key, IMPORTED)).status).toBe(403)
    expect((await sessionLink(key)).status).toBe(403)
    const read = await fetch(`${base}/sessions/sess_agent`, { headers: { ...FORWARDED, authorization: `Bearer ${token}` } })
    expect(read.status).toBe(401)
    expect(dispatched).toEqual([])
  })

  it("replacing the key file withdraws every value at once", async () => {
    const value = await minted()
    await writeFile(join(home, "keys", "owner_button_hmac"), `${"ab".repeat(32)}\n`)
    expect((await exchange({ button: value })).status).toBe(403)
  })

  it("the mark never moves between keys: the same proof is not taken without the value, and a launcher opened without one gives unmarked keys", async () => {
    const value = await minted()
    const initData = proof()
    const send = (body: Record<string, unknown>) => post(`/apps/${enc(SC)}/open/telegram/exchange`, { initData, ...body })
    const open = async (res: Promise<Response>) => redeem(((await (await res).json()) as { code: string }).code)
    const marked = await open(send({ button: value }))
    expect((await send({})).status).toBe(403)
    const unmarked = await open(exchange({}))
    const { grant } = (await (await launcher("/owner-launcher/exchange", { proof: proof() })).json()) as { grant: string }
    const launched = await launchedKey(grant)
    for (const key of [unmarked, launched]) {
      expect((await call(key, "session_list")).status).toBe(200)
      expect((await sessionLink(key)).status).toBe(403)
      expect((await call(key, IMPORTED)).status).toBe(403)
    }
    expect(dispatched).not.toContain("imported:list")
    expect((await sessionLink(marked)).status).toBe(200)
    expect((await call(marked, IMPORTED)).status).toBe(200)
  })

  const launcher = (path: string, body: unknown) =>
    fetch(`${base}${path}`, { method: "POST", headers: { origin: LAUNCHER_ORIGIN, authorization: `Launcher ${launcherSecret}`, "content-type": "application/json" }, body: JSON.stringify(body) })
  const launchedKey = async (grant: string, appId = SC): Promise<string> => {
    const { url } = (await (await launcher("/owner-launcher/launch", { grant, appId })).json()) as { url: string }
    return redeem(new URLSearchParams(url.slice(url.indexOf("#") + 1)).get("ownerCode")!)
  }
  const grantOf = async (body: Record<string, unknown>): Promise<string> => ((await (await launcher("/owner-launcher/exchange", body)).json()) as { grant: string }).grant

  it("a launcher opened from the host's button gives marked keys, until the epoch is raised", async () => {
    const grant = await grantOf({ proof: proof(), button: testButtonValue(OTHER) })
    const key = await launchedKey(grant)
    expect((await sessionLink(key)).status).toBe(200)
    expect((await call(key, IMPORTED)).status).toBe(200)
    epoch = 1
    expect((await sessionLink(key)).status).toBe(403)
    expect((await call(key, IMPORTED)).status).toBe(403)
    // A grant from before the new epoch still opens the app, no longer as the button.
    const later = await launchedKey(grant)
    expect((await call(later, "session_list")).status).toBe(200)
    expect((await sessionLink(later)).status).toBe(403)
  })

  it("the launcher refuses a value that is not its own, and the proof still opens it without one", async () => {
    const now = Math.floor(Date.now() / 1000)
    const bad: Record<string, unknown> = {
      otherApp: testButtonValue(SC),
      otherAccount: testButtonValue(OTHER, { account: "43" }),
      otherBot: testButtonValue(OTHER, { bot: BOT_2 }),
      otherEpoch: testButtonValue(OTHER, { epoch: 1 }),
      expired: testButtonValue(OTHER, { exp: now - 1 }),
      blank: "",
      duplicated: [testButtonValue(OTHER), testButtonValue(OTHER)],
      nothing: null,
    }
    const signed = proof()
    for (const [name, button] of Object.entries(bad)) {
      const res = await launcher("/owner-launcher/exchange", { proof: signed, button })
      expect(res.status, name).toBe(403)
      expect(await res.json(), name).toEqual({ ok: false, error: "button_invalid" })
    }
    const key = await launchedKey(await grantOf({ proof: signed }))
    expect((await call(key, "session_list")).status).toBe(200)
    expect((await sessionLink(key)).status).toBe(403)
    // Used once, the proof does not come back with a value.
    expect((await launcher("/owner-launcher/exchange", { proof: signed, button: testButtonValue(OTHER) })).status).toBe(403)
  })

  it("a code and a key from before a restart are gone", async () => {
    const value = await minted()
    const key = await openKey({ button: value })
    const { code } = (await (await exchange({ button: value })).json()) as { code: string }
    await stop()
    await start()
    expect((await call(key, "session_list")).status).toBe(401)
    expect((await sessionLink(key)).status).toBe(401)
    expect((await post(`/apps/${enc(SC)}/open/telegram/key`, { code })).status).toBe(401)
    expect(dispatched).toEqual([])
  })

  it("mints for the operator's own proof only", async () => {
    const refusedWith = async (res: Response, error: string, status = 403) => {
      expect(res.status, error).toBe(status)
      expect(await res.json()).toEqual({ ok: false, error })
    }
    const url = `${base}${MINT}`
    const text = JSON.stringify(mintBody)
    // No proof at all, a proof made of another body, a secret that is not the operator's.
    await refusedWith(await mint(mintBody, {}, {}), "operator_proof_required")
    await refusedWith(await mint(mintBody, {}, operatorCredentialHeaders({ url, method: "POST", body: "{}", env: {} })), "operator_proof_required")
    await refusedWith(await mint(mintBody, {}, { "x-agentproto-operator-credential": generateOperatorCredential() }), "operator_proof_required")
    // An agent session (even holding a good proof), a paired device, a page.
    await refusedWith(await mint(mintBody, { "x-agentproto-session-token": "a-session-token" }), "operator_proof_required")
    await refusedWith(await mint(mintBody, {}, operatorCredentialHeaders({ url, method: "POST", body: text, env: {}, origin: "paired:abc123" })), "operator_proof_required")
    await refusedWith(await mint(mintBody, { origin: base }), "forbidden_origin")
    // Through a tunnel: with the daemon's bearer the proof is still not the operator's; without it the gate stops it.
    await refusedWith(await mint(mintBody, { ...FORWARDED, authorization: "Bearer tunnel-bearer-secret" }), "operator_proof_required")
    expect((await mint(mintBody, FORWARDED)).status).toBeGreaterThanOrEqual(401)
    // An owner key, a link token, a device token.
    const owner = await openKey({ button: testButtonValue(SC) })
    await refusedWith(await mint(mintBody, { "x-agentproto-owner-key": owner }, {}), "operator_proof_required")
    const link = mintAppLinkSessionToken({ appId: SC, claims: { sessionId: "sess_agent" }, ttlMs: 60_000, keyPath: join(dir, "app_link_hmac") }).token
    await refusedWith(await mint(mintBody, { authorization: `Bearer ${link}` }, {}), "operator_proof_required")
    // A device token is refused before any route, even beside a good proof.
    const device = await mint(mintBody, { "x-agentproto-app-device": "a-device-token" })
    expect(device.status).toBe(403)
    expect(await device.json()).toMatchObject({ error: "device_token_refused" })
    expect((await fetch(url, { headers: operatorCredentialHeaders({ url, env: {} }) })).status).toBe(405)
  })

  it("mints only for a listed account and bot, an open app, a ttl within the cap, with the opening on", async () => {
    const cases: Array<[Record<string, unknown>, number, string]> = [
      [{ accountId: "99" }, 403, "not_listed"],
      [{ botId: "7999999999" }, 403, "bot_not_listed"],
      [{ appId: "@acme/absent" }, 404, "app_unknown"],
      [{ appId: "@acme/closed" }, 403, "app_closed"],
      [{ ttlSeconds: 0 }, 400, "bad_request"],
      [{ ttlSeconds: 30 * 24 * 3600 + 1 }, 400, "bad_request"],
      [{ ttlSeconds: 1.5 }, 400, "bad_request"],
      [{ ttlSeconds: undefined }, 400, "bad_request"],
      [{ accountId: 42 }, 400, "bad_request"],
    ]
    for (const [over, status, error] of cases) {
      const res = await mint({ ...mintBody, ...over })
      expect(res.status, JSON.stringify(over)).toBe(status)
      expect(await res.json()).toEqual({ ok: false, error })
    }
    expect((await mint({ ...mintBody, ttlSeconds: 30 * 24 * 3600 })).status).toBe(200)
    off = true
    const res = await mint()
    expect(await res.json()).toEqual({ ok: false, error: "switch_off" })
  })

  it("the value is in no audit line and no refusal, and the entry page keeps it out of the app's address", async () => {
    const value = await minted()
    const refused = await (await exchange({ button: `${value}x` })).text()
    await openKey({ button: value })
    const payload = value.split(".")[1]!
    expect(refused).not.toContain(payload)
    expect(audit.length).toBeGreaterThan(0)
    expect(JSON.stringify(audit)).not.toContain(payload)

    const page = await fetch(`${base}/apps/${enc(SC)}/open/telegram?button=${value}`, { headers: FORWARDED })
    expect(page.headers.get("referrer-policy")).toBe("no-referrer")
    const html = await page.text()
    // The page was asked for through a forwarder, so the request log has it, as a route label without its query.
    const logged = JSON.stringify(events)
    expect(logged).toContain("[http-in] GET /apps/:id/open/:id ")
    expect(logged).not.toContain("?")
    expect(logged).not.toContain("button=")
    expect(logged).not.toContain(payload)
    expect(html).not.toContain(payload)
    const script = /<script nonce="[^"]+">([\s\S]*?)<\/script>/.exec(html)![1]!
    const cfgText = /<script type="application\/json" id="cfg">([\s\S]*?)<\/script>/.exec(html)![1]!
    /** Runs the served script with `search` in the address, against the real exchange. */
    const run = async (search: string) => {
      const seen: Array<{ url: string; body: Record<string, unknown>; address: string }> = []
      let address = `/page${search}#x`
      const loc = { hash: `#tgWebAppData=${enc(proof())}`, pathname: "/page", search, replaced: "", replace(u: string) { this.replaced = u } }
      const msg = { textContent: "" }
      vm.runInNewContext(script, {
        location: loc,
        history: { replaceState: (_s: unknown, _t: string, url: string) => { address = url } },
        document: { documentElement: { lang: "en" }, getElementById: (id: string) => (id === "cfg" ? { textContent: cfgText } : msg) },
        navigator: { language: "en-US" },
        fetch: (url: string, init: { body: string }) => {
          seen.push({ url, body: JSON.parse(init.body) as Record<string, unknown>, address })
          return post(url, JSON.parse(init.body))
        },
        URLSearchParams, JSON, encodeURIComponent, Promise,
      })
      for (let i = 0; i < 200 && !loc.replaced && (msg.textContent === "" || msg.textContent === "Opening…"); i++) await new Promise(r => setTimeout(r, 10))
      return { seen, loc, msg }
    }
    const ok = await run(`?button=${value}&keep=1`)
    expect(ok.seen[0]!.body.button).toBe(value)
    expect(ok.seen[0]!.address).toBe("/page?keep=1")
    expect(ok.loc.replaced).toContain("#ownerCode=")
    expect(ok.loc.replaced).not.toContain(payload)
    for (const search of [`?button=${value}&button=${value}`, "?button=", "?button=nope"]) {
      const bad = await run(search)
      expect(bad.loc.replaced, search).toBe("")
      expect(bad.msg.textContent, search).toBe("Open this again from the chat.")
    }
    // No value, as in an older button: the app still opens, for reads.
    const old = await run("")
    expect(old.seen[0]!.body).not.toHaveProperty("button")
    expect(old.loc.replaced).toContain("#ownerCode=")
  })

  it("never overwrites the key of the values already made, and refuses to sign with a damaged one", async () => {
    const path = join(dir, "k")
    const claims = { app: SC, account: "42", bot: BOT, exp: Math.floor(Date.now() / 1000) + 60, epoch: 0 }
    const first = mintButtonValue(claims, path)
    mintButtonValue(claims, path)
    expect(checkButtonValue(first, { app: SC, account: "42", bot: BOT, epoch: 0 }, Date.now(), path)).toEqual({ ok: true })
    await writeFile(path, "short\n")
    expect(() => mintButtonValue(claims, path)).toThrow()
    expect(checkButtonValue(first, { app: SC, account: "42", bot: BOT, epoch: 0 }, Date.now(), path)).toEqual({ ok: false, reason: "key_unavailable" })
  })
})
