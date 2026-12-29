/**
 * AIP-53 owner opening, the session link: a live key of the session app is traded for the link-session token of one agent session, bound to the key.
 * Real: the HTTP server, the exchange and key routes, the link gate and the tool-call route. Faked: the client that signs the proof (a throwaway test
 * key), the session records (kind by id) and the dispatch of tools (recorded). A forwarded request (`X-Forwarded-For`) reads as one that crossed a tunnel.
 */

import { afterEach, describe, expect, it } from "vitest"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createMcpServer } from "@agentproto/mcp-server"

import { startHttpServer, type RuntimeHttpServerOptions } from "../http/http-server.js"
import { createRuntimeEvents } from "../events.js"
import { createSessionsRegistry } from "../sessions/sessions.js"
import type { PtyFactory, PtyProcess } from "../sessions/sessions.js"
import { createAppRegistry } from "../apps/registry.js"
import { appLinkSessionStillValid } from "../apps/link-gate.js"
import { mintAppLinkSessionToken, resetAppLinkSigningKeyCacheForTests } from "../apps/link-token.js"
import type { ConversationStore } from "../conversations/conversations.js"
import type { HeartbeatRunner } from "../automation/heartbeat.js"
import type { OwnerAuditEntry } from "../apps/owner-opening/service.js"
import type { OwnerOpeningSetting } from "../apps/owner-opening/settings.js"
import { newTestTelegramKeys, proofFields, signProof } from "./helpers/telegram-ed25519-fixture.js"

const BOT = "7000000001"
const OWNER = "42"
const SC = "@agentproto/session-chat"
const OTHER = "@acme/gouts"
const FORWARDED = { "x-forwarded-for": "203.0.113.7" }
const keys = newTestTelegramKeys()
const KINDS: Record<string, string> = {
  sess_agent: "agent-cli",
  sess_agent_2: "agent-cli",
  sess_term: "terminal",
  sess_cmd: "command",
  sess_browser: "browser",
  sess_ext: "external",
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

const on = (over: Partial<Extract<OwnerOpeningSetting, { state: "on" }>> = {}): OwnerOpeningSetting => ({ state: "on", telegramIds: [OWNER], telegramBotIds: [BOT], closedApps: [], ...over })
let seq = 0
const proof = (): string => signProof({ ...proofFields({ userId: 42 }), query_id: `sl${++seq}` }, BOT, keys)
const enc = encodeURIComponent
const claimsOf = (token: string): Record<string, unknown> => JSON.parse(Buffer.from(token.split(".")[0]!, "base64url").toString("utf8"))

describe("AIP-53 owner opening: the session link", () => {
  let dir = ""
  let keyPath = ""
  const setting: { value: OwnerOpeningSetting } = { value: on() }
  let audit: OwnerAuditEntry[]
  let dispatched: Array<{ tool: string; args: unknown }>

  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true })
    resetAppLinkSigningKeyCacheForTests()
  })

  async function withServer(fn: (base: string) => Promise<void>): Promise<void> {
    dir = await mkdtemp(join(tmpdir(), "agentproto-owner-session-link-"))
    keyPath = join(dir, "app_link_hmac")
    setting.value = on()
    audit = []
    dispatched = []
    const registry = createAppRegistry()
    await writeFile(join(dir, "ui.html"), "<!doctype html><html><body>chat</body></html>")
    registry.upsertApp({
      appId: SC,
      dir,
      agents: [],
      workflows: [],
      unvalidatedAgentTools: [],
      ui: {
        path: join(dir, "ui.html"),
        tools: ["session_list", "conversation_read", "agent_prompt"],
        toolScope: { conversation_read: { idOrName: "$link.sessionId" }, agent_prompt: { sessionId: "$link.sessionId" } },
      },
    } as never)
    registry.upsertApp({ appId: OTHER, dir, agents: [], workflows: [], unvalidatedAgentTools: [], ui: { path: join(dir, "ui.html"), tools: ["notes_list"] } } as never)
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
      appLinkKeyPath: keyPath,
      appToolCallDeps: { dispatchTool: async (tool: string, args: unknown) => { dispatched.push({ tool, args }); return { ok: true } } },
      ownerOpening: {
        readSetting: async () => setting.value,
        telegramPublicKey: keys.publicKey,
        audit: e => audit.push(e),
        postLimits: { perClient: 1000, refusedOverall: 100000 },
        sessions: { get: (id: string) => (KINDS[id] === undefined ? undefined : { kind: KINDS[id] }) },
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
  async function openKey(base: string, app: string): Promise<string> {
    const ex = (await (await post(base, `/apps/${enc(app)}/open/telegram/exchange`, { initData: proof() })).json()) as { code: string }
    return ((await (await post(base, `/apps/${enc(app)}/open/telegram/key`, { code: ex.code })).json()) as { key: string }).key
  }
  const issue = (base: string, app: string, key: string | undefined, body: unknown) =>
    post(base, `/apps/${enc(app)}/open/telegram/session-link`, body, key === undefined ? {} : { "x-agentproto-owner-key": key })
  const linkCall = (base: string, token: string, tool: string, args: Record<string, unknown>) =>
    fetch(`${base}/apps/${enc(SC)}/tool-call`, {
      method: "POST",
      headers: { ...FORWARDED, "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ tool, args }),
    })

  it("C1: only the key of the session app is traded, and the body decides nothing but the session", async () => {
    await withServer(async base => {
      const scKey = await openKey(base, SC)
      const otherKey = await openKey(base, OTHER)
      // The key of another app, on the session app's route and on its own: 403, no token.
      for (const [app, key] of [[SC, otherKey], [OTHER, otherKey], [OTHER, scKey]] as const) {
        const res = await issue(base, app, key, { sessionId: "sess_agent" })
        expect(res.status).toBe(403)
        expect(JSON.stringify(await res.json())).not.toContain("token\":\"")
      }
      // No key, an expired or unknown key: 401, no token.
      expect((await issue(base, SC, undefined, { sessionId: "sess_agent" })).status).toBe(401)
      expect((await issue(base, SC, "aok_not-a-key", { sessionId: "sess_agent" })).status).toBe(401)
      // Fields the caller adds change nothing about the token.
      const res = await issue(base, SC, scKey, { sessionId: "sess_agent", appId: OTHER, telegramUserId: "1", approvalId: "a1", ttlMs: 999_999_999, claims: { x: "y" } })
      expect(res.status).toBe(200)
      const { token, exp } = (await res.json()) as { token: string; exp: number }
      const payload = claimsOf(token) as { appId: string; claims: Record<string, string>; kind: string }
      expect(payload.kind).toBe("session")
      expect(payload.appId).toBe(SC)
      expect(payload.claims.sessionId).toBe("sess_agent")
      expect(payload.claims.telegramUserId).toBe(OWNER)
      expect(payload.claims.approvalId).toBeUndefined()
      expect(payload.claims.x).toBeUndefined()
      expect(exp - Math.floor(Date.now() / 1000)).toBeLessThanOrEqual(30 * 60)
      // The same origin and JSON rules as the other POSTs.
      const noOrigin = await fetch(`${base}/apps/${enc(SC)}/open/telegram/session-link`, { method: "POST", headers: { ...FORWARDED, "content-type": "application/json", "x-agentproto-owner-key": scKey }, body: "{}" })
      expect(noOrigin.status).toBe(403)
    })
  })

  it("C4: agent sessions by exact id only", async () => {
    await withServer(async base => {
      const key = await openKey(base, SC)
      const statuses: number[] = []
      const errors = new Set<string>()
      for (const sessionId of ["sess_term", "sess_cmd", "sess_browser", "sess_ext", "sess_unknown", "a-name", "", 12, null, { a: 1 }, "../x"]) {
        const res = await issue(base, SC, key, { sessionId })
        statuses.push(res.status)
        const body = (await res.json()) as { error?: string; token?: string }
        errors.add(String(body.error))
        expect(body.token).toBeUndefined()
      }
      expect(new Set(statuses)).toEqual(new Set([404]))
      expect(errors).toEqual(new Set(["session_not_found"]))
      expect((await issue(base, SC, key, { sessionId: "sess_agent_2" })).status).toBe(200)
    })
  })

  it("the token reads and writes only its own session, through the app's tool scope, like the link in a chat message", async () => {
    await withServer(async base => {
      const key = await openKey(base, SC)
      const { token } = (await (await issue(base, SC, key, { sessionId: "sess_agent" })).json()) as { token: string }
      const own = await linkCall(base, token, "agent_prompt", { sessionId: "sess_agent", prompt: "hi" })
      expect(own.status).toBe(200)
      expect(dispatched.map(d => d.tool)).toContain("agent_prompt")
      // A tool outside the scope, and the list, stay refused; the pinned argument cannot name another session.
      await linkCall(base, token, "session_list", {})
      expect(dispatched.map(d => d.tool)).not.toContain("session_list")
      await linkCall(base, token, "conversation_read", { idOrName: "sess_agent_2" })
      const reads = dispatched.filter(d => d.tool === "conversation_read")
      expect(reads.every(d => JSON.stringify(d.args).includes("sess_agent_2") === false)).toBe(true)
    })
  })

  it("C3: the token stops with its key (account, bot, app switch, closed app) at the very next call, and a key the host does not know binds nothing", async () => {
    const withdrawals: Array<[string, () => OwnerOpeningSetting]> = [
      ["the account", () => on({ telegramIds: ["7"] })],
      ["the bot list", () => on({ telegramBotIds: [] })],
      ["the switch", () => ({ state: "off" }) as OwnerOpeningSetting],
      ["the app", () => on({ closedApps: [SC] })],
    ]
    for (const [label, withdraw] of withdrawals) {
      await withServer(async base => {
        const key = await openKey(base, SC)
        const { token } = (await (await issue(base, SC, key, { sessionId: "sess_agent" })).json()) as { token: string }
        expect((await linkCall(base, token, "agent_prompt", { sessionId: "sess_agent", prompt: "a" })).status, `${label}: before`).toBe(200)
        // A stream opened with this token is re-read on a timer with the same check; it holds while the key lives and ends once it is withdrawn.
        const asRequest = { headers: { authorization: `Bearer ${token}` }, url: "/sessions/sess_agent/events/stream" } as never
        expect(appLinkSessionStillValid(asRequest, keyPath), `${label}: stream before`).toBe(true)
        setting.value = withdraw()
        const after = await linkCall(base, token, "agent_prompt", { sessionId: "sess_agent", prompt: "b" })
        expect(after.status, `${label}: after`).toBeGreaterThanOrEqual(401)
        expect(after.status).toBeLessThanOrEqual(403)
        expect(appLinkSessionStillValid(asRequest, keyPath), `${label}: stream after`).toBe(false)
        // The key itself is gone with it, and a new link cannot be had.
        expect((await issue(base, SC, key, { sessionId: "sess_agent" })).status).toBeGreaterThanOrEqual(401)
      })
    }
    await withServer(async base => {
      // After a restart no key exists: a token that names one (here a signed one for a key never issued) is refused.
      const forged = mintAppLinkSessionToken({ appId: SC, claims: { sessionId: "sess_agent", telegramUserId: OWNER, ownerKeyRef: "0".repeat(64) }, ttlMs: 60_000, keyPath }).token
      expect((await linkCall(base, forged, "agent_prompt", { sessionId: "sess_agent", prompt: "x" })).status).toBe(401)
    })
  })

  it("C5: one audit line per issue and per refusal with the real client address, no key or token in it, and a limit per account apart from the openings", async () => {
    await withServer(async base => {
      const key = await openKey(base, SC)
      const ok = await issue(base, SC, key, { sessionId: "sess_agent" })
      const { token } = (await ok.json()) as { token: string }
      await issue(base, SC, key, { sessionId: "sess_term" })
      const lines = audit.filter(e => e.route === "session_link")
      expect(lines.map(e => e.ok)).toEqual([true, false])
      for (const line of lines) expect(line.ip).toBe("203.0.113.7")
      expect(lines[0]!.telegramUserId).toBe(OWNER)
      const dump = JSON.stringify(audit)
      expect(dump).not.toContain(key)
      expect(dump).not.toContain(token)
      // The limit: past 30 a minute the answer is 429; a new opening still passes.
      let limited = 0
      for (let i = 0; i < 40; i++) if ((await issue(base, SC, key, { sessionId: "sess_agent" })).status === 429) limited++
      expect(limited).toBeGreaterThan(0)
      expect(audit.some(e => e.route === "session_link" && e.reason === "rate_limited")).toBe(true)
      expect(await openKey(base, SC)).toMatch(/^aok_/)
    })
  })
})
