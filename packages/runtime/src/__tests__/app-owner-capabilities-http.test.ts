/**
 * The capability list over HTTP, held to the real decision: for every name, the list and the route that runs the witness call answer the same.
 * Real: the server, the routes, the link gate, link-auth, the configuration and registry files of a temporary home. Faked: the signer of the
 * proof, the session records and the dispatch of tools (recorded: a call counts as possible only when it reached it).
 */

import { afterEach, describe, expect, it } from "vitest"
import { createHmac, sign } from "node:crypto"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createMcpServer } from "@agentproto/mcp-server"

import { binding, identity, person, raw } from "../access/__tests__/fixtures.js"
import { initDataRoot } from "../apps/data-markers.js"
import { mintAppLinkToken, resetAppLinkSigningKeyCacheForTests } from "../apps/link-token.js"
import { mintButtonValue } from "../apps/owner-opening/button-value.js"
import { CAPABILITY_WITNESSES, linkCapabilities, WITNESS_SESSION, type CapabilityList, type CapabilityName } from "../apps/owner-opening/capabilities.js"
import { createAppRegistry } from "../apps/registry.js"
import type { ConversationStore } from "../conversations/conversations.js"
import { createRuntimeEvents } from "../events.js"
import type { HeartbeatRunner } from "../automation/heartbeat.js"
import { startHttpServer, type RuntimeHttpServerOptions } from "../http/http-server.js"
import type { TelegramBotCredsStore } from "../messaging/telegram-bot-creds.js"
import { createSessionsRegistry, type PtyFactory, type PtyProcess } from "../sessions/sessions.js"
import { FAKE_BOT_TOKEN } from "./helpers/telegram-init-data-fixture.js"
import { newTestTelegramKeys, proofFields } from "./helpers/telegram-ed25519-fixture.js"

const BOT = FAKE_BOT_TOKEN.split(":")[0]!
const OWNER = "42"
const SC = "@agentproto/session-chat"
const SESSION = "sess_agent"
const FORWARDED = { "x-forwarded-for": "203.0.113.7" }
const keys = newTestTelegramKeys()
const enc = encodeURIComponent
const NAMES = Object.keys(CAPABILITY_WITNESSES) as CapabilityName[]
/** Declared by the app, closed gestures included: a declaration alone opens none of them. `task_create` is left out on purpose. */
const UI_TOOLS = [...new Set(NAMES.map(name => CAPABILITY_WITNESSES[name][0]))].filter(tool => tool !== "task_create")
const pinned = (arg: string) => ({ [arg]: "$link.sessionId" })
const TOOL_SCOPE = {
  conversation_read: pinned("idOrName"),
  message_send: pinned("to"),
  agent_prompt: pinned("sessionId"),
  agent_interrupt: pinned("sessionId"),
  permissions_list: pinned("sessionId"),
  permissions_respond: {},
  session_queue_list: pinned("sessionId"),
  session_queue_drop: pinned("sessionId"),
  session_queue_deliver: pinned("sessionId"),
}

let seq = 0
/** A proof both the owner opening and `link-auth` accept. */
function proof(): string {
  const fields: Array<[string, string]> = Object.entries({ ...proofFields({ userId: 42 }), query_id: `cap${++seq}` })
  const lines = (list: Array<[string, string]>) => [...list].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, v]) => `${k}=${v}`).join("\n")
  const signature = sign(null, Buffer.from(`${BOT}:WebAppData\n${lines(fields)}`, "utf8"), keys.privateKey).toString("base64url")
  const signed: Array<[string, string]> = [...fields, ["signature", signature]]
  const secret = createHmac("sha256", "WebAppData").update(FAKE_BOT_TOKEN).digest()
  return new URLSearchParams([...signed, ["hash", createHmac("sha256", secret).update(lines(signed)).digest("hex")]]).toString()
}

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
const creds: TelegramBotCredsStore = { read: async () => ({ token: FAKE_BOT_TOKEN, updatedAt: "2026-01-01T00:00:00.000Z" }) as never, write: async () => {}, exists: async () => true }

const flat = (list: CapabilityList): Record<string, boolean> =>
  Object.fromEntries(NAMES.map(name => {
    const [head, tail] = name.split(".") as [string, string?]
    const value = list.can[head]
    return [name, (tail === undefined ? value : (value as Record<string, boolean>)[tail]) as boolean]
  }))
const allowed = (list: CapabilityList): string[] => Object.entries(flat(list)).filter(([, can]) => can).map(([name]) => name)

describe("the capability list over HTTP", () => {
  let dir = ""
  let dispatched: string[] = []
  const savedHome = process.env.AGENTPROTO_HOME

  afterEach(async () => {
    if (savedHome === undefined) delete process.env.AGENTPROTO_HOME
    else process.env.AGENTPROTO_HOME = savedHome
    if (dir) await rm(dir, { recursive: true, force: true })
    resetAppLinkSigningKeyCacheForTests()
  })

  const writeConfig = (opening: { telegramIds?: string[]; door?: boolean } = {}) =>
    writeFile(join(dir, "home", "config.json"), JSON.stringify({
      apps: { ownerOpening: { enabled: true, telegramIds: opening.telegramIds ?? [OWNER], telegramBotIds: [BOT] } },
      ...(opening.door === false ? {} : { access: { doors: { telegram: "registry" } } }),
    }))
  const writeRegistry = async (screenOnly = false) => {
    await mkdir(join(dir, "home", "access"), { recursive: true, mode: 0o700 })
    const value = raw(screenOnly
      ? { persons: [person("ada", { identities: [identity(OWNER)] })], bindings: [binding("see", { permissions: ["app.screen.open"] })] }
      : { persons: [person("ada", { identities: [identity(OWNER)] })], bindings: [binding("own")] })
    await writeFile(join(dir, "home", "access", "registry.json"), JSON.stringify(value), { mode: 0o600 })
  }

  async function withServer(fn: (base: string) => Promise<void>): Promise<void> {
    dir = await mkdtemp(join(tmpdir(), "agentproto-capabilities-"))
    await mkdir(join(dir, "home"), { recursive: true })
    process.env.AGENTPROTO_HOME = join(dir, "home")
    initDataRoot(join(dir, "home", "app-data"))
    await writeConfig()
    await writeRegistry()
    await writeFile(join(dir, "ui.html"), "<!doctype html><html><body></body></html>")
    dispatched = []
    const registry = createAppRegistry()
    registry.upsertApp({ appId: SC, dir, agents: [], workflows: [], unvalidatedAgentTools: [], ui: { path: join(dir, "ui.html"), tools: UI_TOOLS, toolScope: TOOL_SCOPE } } as never)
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
      telegramCreds: creds,
      appToolCallDeps: {
        dispatchTool: async (tool: string) => { dispatched.push(tool); return { ok: true } },
        findPendingPermission: (id: string) => (id === "witness" ? ({ id, sessionId: SESSION }) as never : undefined),
      },
      ownerOpening: {
        telegramPublicKey: keys.publicKey,
        audit: () => {},
        sessions: { get: () => ({ kind: "agent-cli" }) },
        buttonKeyPath: join(dir, "button-key"),
        postLimits: { perClient: 1000, refusedOverall: 10_000 },
      },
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
  const open = `/apps/${enc(SC)}/open/telegram`
  const keyHeader = (key: string) => ({ "x-agentproto-owner-key": key })

  async function openKey(base: string, withButton = true): Promise<{ key: string; capabilities: CapabilityList }> {
    const button = mintButtonValue({ app: SC, account: OWNER, bot: BOT, exp: Math.floor(Date.now() / 1000) + 600, epoch: 0 }, join(dir, "button-key"))
    const { code } = (await (await post(base, `${open}/exchange`, { initData: proof(), ...(withButton ? { button } : {}) })).json()) as { code: string }
    return (await (await post(base, `${open}/key`, { code })).json()) as { key: string; capabilities: CapabilityList }
  }
  const readList = (base: string, key: string) => post(base, `${open}/capabilities`, {}, keyHeader(key))

  /** Makes every witness call with one credential and says which ones reached the dispatcher. */
  async function real(base: string, headers: Record<string, string>): Promise<Record<string, boolean>> {
    const out: Record<string, boolean> = {}
    for (const name of NAMES) {
      const [tool, args] = CAPABILITY_WITNESSES[name]
      dispatched = []
      await (await fetch(`${base}/apps/${enc(SC)}/tool-call`, { method: "POST", headers: { ...FORWARDED, "content-type": "application/json", ...headers }, body: JSON.stringify({ tool, args: args(SESSION) }) })).text()
      out[name] = dispatched.length > 0
    }
    return out
  }

  /** The key's list, from both routes that carry it, equal to what the key's calls really do. */
  async function keyParity(base: string, withButton = true): Promise<CapabilityList> {
    const opened = await openKey(base, withButton)
    const read = (await (await readList(base, opened.key)).json()) as { capabilities: CapabilityList }
    expect(read.capabilities).toEqual(opened.capabilities)
    expect(flat(read.capabilities)).toEqual(await real(base, keyHeader(opened.key)))
    return read.capabilities
  }

  it("the owner's list is what the owner's calls do, and never holds the closed gestures", async () => {
    await withServer(async base => {
      const list = await keyParity(base)
      expect(list).toMatchObject({ access: "owner", channel: "telegram", fromButton: true, appId: SC })
      expect(allowed(list)).toEqual(expect.arrayContaining(["prompt", "stop", "createSession", "setModel", "rename", "usage"]))
      const can = flat(list)
      for (const name of ["approvals", "permissions.answer", "accounts.write", "pair", "accessSettings", "tunnels", "schedule.create", "tasks.create"] as const) expect(can[name], name).toBe(false)
      expect(list.where).toMatchObject({ approvals: "approval-card", "permissions.answer": "approval-card", "schedule.create": "paired-browser" })
    })
  })

  it("with the registry door off, the list follows the bounded rules the key then gets", async () => {
    await withServer(async base => {
      await writeConfig({ door: false })
      const list = await keyParity(base)
      expect(list.access).toBe("owner")
      expect(flat(list).prompt).toBe(false)
      expect(flat(list).listSessions).toBe(true)
    })
  })

  it("a key not opened from the button lists reads only, and says how to get the rest", async () => {
    await withServer(async base => {
      const list = await keyParity(base, false)
      expect(list.fromButton).toBe(false)
      expect(flat(list).prompt).toBe(false)
      expect(list.where?.prompt).toBe("reopen")
    })
  })

  it("a screen-only account is a guest, with the guest's list", async () => {
    await withServer(async base => {
      await writeRegistry(true)
      const list = await keyParity(base)
      expect(list.access).toBe("guest")
      expect(flat(list).prompt).toBe(false)
      expect(flat(list).createSession).toBe(false)
      expect(list.where).toBeUndefined()
    })
  })

  it("a withdrawn account gets no list, and none of its calls runs", async () => {
    await withServer(async base => {
      const { key } = await openKey(base)
      await writeConfig({ telegramIds: ["7"] })
      const res = await readList(base, key)
      expect(res.status).toBe(403)
      expect(await res.json()).toEqual({ ok: false, error: "owner_access_withdrawn" })
      expect(Object.values(await real(base, keyHeader(key))).some(Boolean)).toBe(false)
    })
  })

  it("the list route takes a live key in its header, from the same origin, and nothing else", async () => {
    await withServer(async base => {
      const { key } = await openKey(base)
      expect((await post(base, `${open}/capabilities`, {})).status).toBe(401)
      expect((await post(base, `${open}/capabilities`, {}, keyHeader("aok_not-a-key"))).status).toBe(401)
      expect((await post(base, `${open}/capabilities`, {}, { ...keyHeader(key), origin: "https://evil.example" })).status).toBe(403)
    })
  })

  it("a session link answers with the key's list and the token's own, each equal to what its credential does", async () => {
    await withServer(async base => {
      const { key, capabilities } = await openKey(base)
      const link = (await (await post(base, `${open}/session-link`, { sessionId: SESSION }, keyHeader(key))).json()) as { token: string; capabilities: CapabilityList; tokenCapabilities: CapabilityList }
      expect(link.capabilities).toEqual(capabilities)
      expect(link.tokenCapabilities).toMatchObject({ access: "link", channel: "telegram", sessionId: SESSION })
      expect(flat(link.tokenCapabilities)).toEqual(await real(base, { authorization: `Bearer ${link.token}` }))
      expect(flat(link.tokenCapabilities)["permissions.answer"]).toBe(true)
    })
  })

  it("a public link gets its tool scope and nothing of the owner's, whoever opens it", async () => {
    await withServer(async base => {
      // The account in the link is the owner's own, listed and alive in the registry: the link still gives the link's rights only.
      const linkToken = mintAppLinkToken({ appId: SC, claims: { telegramUserId: OWNER, sessionId: SESSION }, ttlMs: 60_000, pendingTelegramAuth: true, keyPath: join(dir, "app_link_hmac") }).token
      const res = await post(base, `/apps/${enc(SC)}/link-auth`, { linkToken, initData: proof() })
      const out = (await res.json()) as { token: string; capabilities: CapabilityList }
      expect(out.capabilities).toMatchObject({ access: "link", appId: SC, sessionId: SESSION })
      expect(out.capabilities.fromButton).toBeUndefined()
      expect(flat(out.capabilities)).toEqual(await real(base, { authorization: `Bearer ${out.token}` }))
      expect(allowed(out.capabilities).sort()).toEqual(["interrupt", "message", "permissions.answer", "permissions.read", "prompt", "queue.deliver", "queue.drop", "queue.read", "readConversation"])
      // A link token is no key: the key's list is not served to it.
      expect((await post(base, `${open}/capabilities`, {}, keyHeader(out.token))).status).toBe(401)
    })
  })

  it("a link lists an approval answer only for the approval it names, as the approvals route would judge it", async () => {
    const claims = { telegramUserId: OWNER, approvalId: "apr_1", authBot: "default" }
    const approvals = { actorIds: [OWNER], botAliases: ["default"], pageApp: SC, channelWired: true }
    const ask = async (more: Partial<Parameters<typeof linkCapabilities>[0]>) =>
      (await linkCapabilities({ app: undefined, appId: SC, tokenAppId: SC, channel: "x", claims, approvals, ...more })).can.approvals
    expect(await ask({})).toBe(true)
    expect(await ask({ claims: { telegramUserId: OWNER, authBot: "default" } })).toBe(false)
    expect(await ask({ claims: { ...claims, telegramUserId: "7" } })).toBe(false)
    expect(await ask({ claims: { ...claims, authBot: "other" } })).toBe(false)
    expect(await ask({ tokenAppId: "@acme/other" })).toBe(false)
    expect(await ask({ approvals: { ...approvals, channelWired: false } })).toBe(false)
    expect(WITNESS_SESSION).toMatch(/^sess_/)
  })
})
