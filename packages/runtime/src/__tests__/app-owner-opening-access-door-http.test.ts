/**
 * `access.doors.telegram` over HTTP: the entry page, the key's tool calls, the session link's tool calls (imported ones included) and
 * `config_set`. Real: the server, the routes, the link gate, the configuration and registry files of a temporary home. Faked: the signer of
 * the proof, the session records and the dispatch of tools.
 */

import { afterEach, describe, expect, it } from "vitest"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { RENAMED_APPS } from "@agentproto/apps"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createMcpServer } from "@agentproto/mcp-server"

import { binding, identity, person, raw } from "../access/__tests__/fixtures.js"
import { MISSING_MESSAGE } from "../access/read.js"
import { initDataRoot } from "../apps/data-markers.js"
import { resetAppLinkSigningKeyCacheForTests } from "../apps/link-token.js"
import { mintButtonValue } from "../apps/owner-opening/button-value.js"
import type { OwnerAuditEntry } from "../apps/owner-opening/service.js"
import { createAppRegistry } from "../apps/registry.js"
import { configSet } from "../config/config-tools.js"
import type { ConversationStore } from "../conversations/conversations.js"
import { createRuntimeEvents } from "../events.js"
import type { HeartbeatRunner } from "../automation/heartbeat.js"
import { startHttpServer, type RuntimeHttpServerOptions } from "../http/http-server.js"
import { createSessionsRegistry, type PtyFactory, type PtyProcess } from "../sessions/sessions.js"
import { newTestTelegramKeys, proofFields, signProof } from "./helpers/telegram-ed25519-fixture.js"

const BOT = "7000000001"
const OWNER = "42"
const SC = "@agentproto/session-chat"
const FORWARDED = { "x-forwarded-for": "203.0.113.7" }
const keys = newTestTelegramKeys()
const enc = encodeURIComponent
const ON = { doors: { telegram: "registry" } }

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

describe("the access door over HTTP", () => {
  let dir = ""
  let audit: OwnerAuditEntry[] = []
  let dispatched: string[] = []
  let imported: string[] = []
  let seq = 0
  const savedHome = process.env.AGENTPROTO_HOME

  afterEach(async () => {
    if (savedHome === undefined) delete process.env.AGENTPROTO_HOME
    else process.env.AGENTPROTO_HOME = savedHome
    if (dir) await rm(dir, { recursive: true, force: true })
    resetAppLinkSigningKeyCacheForTests()
  })

  const writeConfig = (access: unknown) =>
    writeFile(
      join(dir, "home", "config.json"),
      JSON.stringify({
        apps: { ownerOpening: { enabled: true, telegramIds: [OWNER], telegramBotIds: [BOT], importedOpen: { [SC]: { alias: "media", tools: ["list"] } } } },
        ...(access === undefined ? {} : { access }),
      }),
    )
  const writeRegistry = async (more: Record<string, unknown> = {}) => {
    await mkdir(join(dir, "home", "access"), { recursive: true, mode: 0o700 })
    const value = raw({ persons: [person("ada", { identities: [identity(OWNER)] })], bindings: [binding("own")], ...more })
    await writeFile(join(dir, "home", "access", "registry.json"), JSON.stringify(value), { mode: 0o600 })
  }
  const dropRegistry = () => rm(join(dir, "home", "access"), { recursive: true, force: true })

  async function withServer(fn: (base: string) => Promise<void>, extraIds: string[] = []): Promise<void> {
    dir = await mkdtemp(join(tmpdir(), "agentproto-access-door-"))
    await mkdir(join(dir, "home"), { recursive: true })
    process.env.AGENTPROTO_HOME = join(dir, "home")
    initDataRoot(join(dir, "home", "app-data"))
    await writeFile(join(dir, "home", "imported-mcps.json"), JSON.stringify({ version: 1, imports: [{ id: "media", alias: "media", addedAt: "2026-01-01T00:00:00.000Z", appId: SC, snapshot: { id: "media", type: "stdio", command: "x", args: [] } }] }))
    await writeFile(join(dir, "ui.html"), "<!doctype html><html><body></body></html>")
    audit = []
    dispatched = []
    imported = []
    const registry = createAppRegistry()
    for (const appId of [SC, ...extraIds]) registry.upsertApp({
      appId,
      dir,
      agents: [],
      workflows: [],
      unvalidatedAgentTools: [],
      ui: {
        path: join(dir, "ui.html"),
        tools: ["session_list", "agent_prompt", "imported:media/list"],
        toolScope: { agent_prompt: { sessionId: "$link.sessionId" }, "imported:media/list": { sessionId: "$link.sessionId" } },
      },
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
      appLinkKeyPath: join(dir, "app_link_hmac"),
      appToolCallDeps: {
        dispatchTool: async (tool: string) => { dispatched.push(tool); return { ok: true } },
        callImportedTool: async (_alias: string, tool: string) => { imported.push(tool); return { ok: true } },
      },
      ownerOpening: { telegramPublicKey: keys.publicKey, audit: e => audit.push(e), sessions: { get: () => ({ kind: "agent-cli" }) }, buttonKeyPath: join(dir, "button-key") },
    }
    const http = await startHttpServer(opts)
    try {
      await fn(`http://127.0.0.1:${port}`)
    } finally {
      await http.stop()
      sessions.shutdown()
    }
  }

  const post = (base: string, path: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(`${base}${path}`, { method: "POST", headers: { ...FORWARDED, origin: base, "content-type": "application/json", ...headers }, body: JSON.stringify(body) })
  /** What the host's own button carries: a session link needs a key opened from it. */
  const button = (app = SC) => mintButtonValue({ app, account: OWNER, bot: BOT, exp: Math.floor(Date.now() / 1000) + 600, epoch: 0 }, join(dir, "button-key"))
  const exchange = (base: string) =>
    post(base, `/apps/${enc(SC)}/open/telegram/exchange`, { initData: signProof({ ...proofFields({ userId: 42 }), query_id: `h${++seq}` }, BOT, keys), button: button() })
  async function openKey(base: string): Promise<string> {
    const { code } = (await (await exchange(base)).json()) as { code: string }
    return ((await (await post(base, `/apps/${enc(SC)}/open/telegram/key`, { code })).json()) as { key: string }).key
  }
  const keyCall = (base: string, key: string) => post(base, `/apps/${enc(SC)}/tool-call`, { tool: "session_list", args: {} }, { "x-agentproto-owner-key": key })
  async function sessionLink(base: string, key: string): Promise<string> {
    const res = await post(base, `/apps/${enc(SC)}/open/telegram/session-link`, { sessionId: "sess_1" }, { "x-agentproto-owner-key": key })
    return ((await res.json()) as { token: string }).token
  }
  const linkCall = (base: string, token: string, tool: string) =>
    fetch(`${base}/apps/${enc(SC)}/tool-call`, {
      method: "POST",
      headers: { ...FORWARDED, "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ tool, args: { sessionId: "sess_1" } }),
    })
  const page = async (base: string) => (await (await fetch(`${base}/apps/${enc(SC)}/open/telegram`, { headers: FORWARDED })).text()).replace(/nonce[-=]"?[A-Za-z0-9+/=]+"?'?/g, "")

  it("serves the same entry page source whether the switch is set or not, so it tells an unproved visitor nothing", async () => {
    await withServer(async base => {
      await writeConfig(undefined)
      const before = await page(base)
      expect(before).toContain('(typeof o.j.message === "string" && o.j.message) || (typeof o.j.error === "string" && TEXT[o.j.error])')
      await writeConfig(ON)
      expect(await page(base)).toBe(before)
    })
  })

  it("lets the key call while the records allow, then refuses the call with the sentence when they are gone", async () => {
    await withServer(async base => {
      await writeConfig(ON)
      await writeRegistry()
      const key = await openKey(base)
      expect((await keyCall(base, key)).status).toBe(200)
      expect(dispatched).toEqual(["session_list"])

      await writeRegistry({ bindings: [] })
      const refused = await keyCall(base, key)
      expect(refused.status).toBe(403)
      expect(await refused.json()).toEqual({ ok: false, error: "owner_access_withdrawn" })
      expect(audit.at(-1)).toMatchObject({ route: "call", identity: `telegram:${OWNER}`, personId: "ada", decision: "no-grant" })

      await dropRegistry()
      expect(await (await keyCall(base, key)).json()).toEqual({ ok: false, error: "owner_access_withdrawn", message: MISSING_MESSAGE })
      const opening = await exchange(base)
      expect(opening.status).toBe(503)
      expect(await opening.json()).toEqual({ ok: false, error: "access_unavailable", message: MISSING_MESSAGE })
      expect(dispatched).toEqual(["session_list"])
    })
  })

  it("leaves what a call may run as it was, switched on or not", async () => {
    await withServer(async base => {
      await writeRegistry()
      for (const access of [undefined, ON]) {
        await writeConfig(access)
        const key = await openKey(base)
        const res = await post(base, `/apps/${enc(SC)}/tool-call`, { tool: "agent_prompt", args: { sessionId: "sess_1" } }, { "x-agentproto-owner-key": key })
        expect(await res.json()).toEqual({ ok: false, error: "host_only" })
      }
      expect(dispatched).toEqual([])
    })
  })

  it("kills a session link, its imported calls included, at its next call once the records refuse", async () => {
    await withServer(async base => {
      await writeConfig(ON)
      await writeRegistry()
      const token = await sessionLink(base, await openKey(base))
      expect((await linkCall(base, token, "agent_prompt")).status).toBe(200)
      expect((await linkCall(base, token, "imported:media/list")).status).toBe(200)
      expect([dispatched, imported]).toEqual([["agent_prompt"], ["list"]])

      await writeRegistry({ bindings: [binding("own"), binding("stop", { effect: "deny" })] })
      expect((await linkCall(base, token, "imported:media/list")).status).toBeGreaterThanOrEqual(401)
      expect((await linkCall(base, token, "agent_prompt")).status).toBeGreaterThanOrEqual(401)
      expect([dispatched, imported]).toEqual([["agent_prompt"], ["list"]])
    })
  })

  it("refuses config_set on everything under `access`, and writes nothing", async () => {
    await withServer(async () => {
      await writeConfig(ON)
      const path = join(dir, "home", "config.json")
      const before = await readFile(path, "utf8")
      for (const key of ["access", "access.doors", "access.doors.telegram"]) {
        for (const change of [{ value: "registry" }, { value: {} }, { unset: true }]) {
          expect(await configSet({ key, ...change }, { bootConfig: {}, events: createRuntimeEvents() }), key).toMatchObject({ ok: false, error: "not_writable" })
        }
      }
      expect(await readFile(path, "utf8")).toBe(before)
    })
  })

  it("honours a session link on the installed app that was judged, not on another id of the same app", async () => {
    const [before, after] = Object.entries(RENAMED_APPS).find(([, to]) => to === SC)!
    await withServer(async base => {
      await writeConfig(ON)
      await writeRegistry({ bindings: [binding("one", { permissions: ["app.screen.open"], on: `host/apps/${enc(before)}` })] })
      const on = (app: string, path: string, body: unknown, headers: Record<string, string> = {}) => post(base, `/apps/${enc(app)}${path}`, body, headers)
      const initData = () => signProof({ ...proofFields({ userId: 42 }), query_id: `h${++seq}` }, BOT, keys)
      expect((await on(after, "/open/telegram/exchange", { initData: initData() })).status).toBe(403)
      const { code } = (await (await on(before, "/open/telegram/exchange", { initData: initData(), button: button(before) })).json()) as { code: string }
      const { key } = (await (await on(before, "/open/telegram/key", { code })).json()) as { key: string }
      const { token } = (await (await on(before, "/open/telegram/session-link", { sessionId: "sess_1" }, { "x-agentproto-owner-key": key })).json()) as { token: string }
      const call = (app: string, tool: string, query = "") =>
        fetch(`${base}/apps/${enc(app)}/tool-call${query}`, { method: "POST", headers: { ...FORWARDED, "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify({ tool, args: { sessionId: "sess_1" } }) })
      for (const tool of ["agent_prompt", "imported:media/list"]) expect((await call(after, tool)).status, tool).toBe(401)
      // Nor through a cross-app call that names it: a token never makes one.
      expect((await call(before, "agent_prompt", `?crossApp=${enc(after)}`)).status).toBe(403)
      expect(dispatched).toEqual([])
      expect(imported).toEqual([])
      expect((await call(before, "agent_prompt")).status).toBe(200)
      expect(dispatched).toEqual(["agent_prompt"])
    }, [before])
  })
})
