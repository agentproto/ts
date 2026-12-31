/**
 * A page call made with the owner key, once the daemon has checked the key and the access records say the account may use the page tools, is the
 * owner's own call from Telegram. Real: the server, the entry routes, the call route, the MCP dispatch, the sessions registry. Faked: the signer
 * of the Telegram proof and the agent.
 */

import { afterEach, describe, expect, it, vi } from "vitest"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { existsSync, readFileSync } from "node:fs"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"

import { binding, identity, person, raw } from "../access/__tests__/fixtures.js"
import { accessRegistryPath } from "../access/read.js"
import { initDataRoot } from "../apps/data-markers.js"
import { mintAppLinkSessionToken, resetAppLinkSigningKeyCacheForTests } from "../apps/link-token.js"
import { mintButtonValue } from "../apps/owner-opening/button-value.js"
import { createAppRegistry } from "../apps/registry.js"
import type { ConversationStore } from "../conversations/conversations.js"
import { createRuntimeEvents } from "../events.js"
import type { HeartbeatRunner } from "../automation/heartbeat.js"
import { startHttpServer } from "../http/http-server.js"
import { createSessionsRegistry, type AgentSessionLike } from "../sessions/sessions.js"
import { registerSessionTools } from "../session-tools.js"
import { inProcessTools } from "../tools/guarded-call/in-process-tools.js"
import { sessionEventsPath } from "../transcripts/transcript-writer.js"
import { newTestTelegramKeys, proofFields, signProof } from "./helpers/telegram-ed25519-fixture.js"

const BOT = "7000000001"
const OWNER = "42"
const SC = "@agentproto/session-chat"
const APP = encodeURIComponent(SC)
const FORWARDED = { "x-forwarded-for": "203.0.113.7" }
const keys = newTestTelegramKeys()
const DOOR = { doors: { telegram: "registry" } }
const REFUSAL = /operator's agreement|reserves compaction/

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

const conversations = { async open() {}, async appendTurn() {}, async read() { return { meta: {}, turns: [] } }, async list() { return [] }, pathFor: (id: string) => id } as never as ConversationStore
const heartbeat: HeartbeatRunner = { start() {}, stop() {}, async fireNow() {} }

describe("the owner's page call from Telegram, as the turn shows it", () => {
  let dir = ""
  let seq = 0
  const savedHome = process.env.AGENTPROTO_HOME
  const savedOrigin = process.env.AGENTPROTO_PUBLIC_HTTP_ORIGIN

  afterEach(async () => {
    if (savedHome === undefined) delete process.env.AGENTPROTO_HOME
    else process.env.AGENTPROTO_HOME = savedHome
    if (savedOrigin !== undefined) process.env.AGENTPROTO_PUBLIC_HTTP_ORIGIN = savedOrigin
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    resetAppLinkSigningKeyCacheForTests()
  })

  const writeRegistry = (more: Record<string, unknown> = {}) =>
    mkdir(join(dir, "home", "access"), { recursive: true, mode: 0o700 }).then(() =>
      writeFile(accessRegistryPath(), JSON.stringify(raw({ persons: [person("ada", { identities: [identity(OWNER)] })], bindings: [binding("own")], ...more })), { mode: 0o600 }))

  async function withServer(
    config: { door?: boolean },
    fn: (ctx: { base: string; sessionId: string; registry: ReturnType<typeof createSessionsRegistry>; prompts: () => Array<Record<string, unknown>> }) => Promise<void>,
  ): Promise<void> {
    dir = await mkdtemp(join(tmpdir(), "agentproto-owner-sender-"))
    await mkdir(join(dir, "home"), { recursive: true })
    process.env.AGENTPROTO_HOME = join(dir, "home")
    delete process.env.AGENTPROTO_PUBLIC_HTTP_ORIGIN
    initDataRoot(join(dir, "home", "app-data"))
    await writeFile(join(dir, "home", "config.json"), JSON.stringify({
      apps: { ownerOpening: { enabled: true, telegramIds: [OWNER], telegramBotIds: [BOT] } },
      ...(config.door === false ? {} : { access: DOOR }),
    }))
    await writeFile(join(dir, "ui.html"), "<!doctype html><html><body></body></html>")
    const apps = createAppRegistry()
    apps.upsertApp({ appId: SC, dir, agents: [], workflows: [], unvalidatedAgentTools: [], ui: { path: join(dir, "ui.html"), tools: ["agent_prompt", "session_compact", "session_restart"], toolScope: { agent_prompt: { sessionId: "$link.sessionId" } } } } as never)
    const sessions = createSessionsRegistry({ persist: false, transcriptDir: dir })
    const agent: AgentSessionLike = { sessionId: "acp", async *send() { yield { kind: "turn-end", reason: "completed" } }, async cancel() {}, async close() {} }
    const sessionId = sessions.spawnAgent({ workspaceSlug: "demo-app", cwd: "/tmp", agentSession: agent, adapterSlug: "fake", label: "worker" }).id
    sessions.get(sessionId)!.contextContinuity = { mode: "manual", compactRequiresOperator: true } as never
    const mcpServerFactory = async () => {
      const server = new McpServer({ name: "owner-sender", version: "0" })
      registerSessionTools(server, { registry: sessions, workspace: dir, noCallerIdentity: "accept" } as never)
      return server
    }
    const tools = inProcessTools(mcpServerFactory)
    const port = await freePort()
    const http = await startHttpServer({
      port,
      auth: { mode: "bearer", token: "tunnel-bearer-secret" },
      mcpServerFactory,
      appToolCallDeps: { dispatchTool: (name, args) => tools.call(name, args) },
      conversations,
      events: createRuntimeEvents(),
      heartbeat,
      meta: { workspace: process.cwd(), registered: [] },
      sessions,
      resolveAgentAdapter: (async () => { throw new Error("not used") }) as never,
      appRegistry: apps,
      appLinkKeyPath: join(dir, "app_link_hmac"),
      approvalsHumanTelegramIds: [OWNER],
      ownerOpening: { telegramPublicKey: keys.publicKey, audit: () => {}, sessions: { get: () => ({ kind: "agent-cli" }) }, buttonKeyPath: join(dir, "button-key") },
    })
    const prompts = () => {
      const p = sessionEventsPath(sessionId, dir)
      const lines = existsSync(p) ? readFileSync(p, "utf8").split("\n").filter(Boolean) : []
      return lines.map(l => JSON.parse(l) as Record<string, unknown>).filter(r => r.kind === "user-prompt")
    }
    try {
      await fn({ base: `http://127.0.0.1:${port}`, sessionId, registry: sessions, prompts })
    } finally {
      await http.stop()
      sessions.shutdown()
    }
  }

  const post = (base: string, path: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(`${base}${path}`, { method: "POST", headers: { ...FORWARDED, origin: base, "content-type": "application/json", ...headers }, body: JSON.stringify(body) })

  async function ownerKey(base: string, button = true): Promise<string> {
    const value = button ? mintButtonValue({ app: SC, account: OWNER, bot: BOT, exp: Math.floor(Date.now() / 1000) + 600, epoch: 0 }, join(dir, "button-key")) : undefined
    const initData = signProof({ ...proofFields({ userId: 42 }), query_id: `k${++seq}` }, BOT, keys)
    const exchanged = (await (await post(base, `/apps/${APP}/open/telegram/exchange`, { initData, ...(value ? { button: value } : {}) })).json()) as { code?: string; error?: string }
    if (!exchanged.code) throw new Error(`exchange refused: ${exchanged.error}`)
    const { key } = (await (await post(base, `/apps/${APP}/open/telegram/key`, { code: exchanged.code })).json()) as { key: string }
    return key
  }

  const call = (base: string, key: string, tool: string, args: Record<string, unknown>, query = "") =>
    fetch(`${base}/apps/${APP}/tool-call${query}`, {
      method: "POST",
      headers: { ...FORWARDED, "content-type": "application/json", "x-agentproto-owner-key": key },
      body: JSON.stringify({ tool, args }),
    })

  const park = (registry: ReturnType<typeof createSessionsRegistry>, sessionId: string) => {
    const desc = registry.get(sessionId)!
    desc.awaitingInput = true
    desc.awaitingQuestion = { source: "structured", text: "Context is at 80%. Continue fresh to avoid losing continuity?", options: ["continue-fresh", "keep-going"] }
    return desc
  }

  it("accepts a /compact prompt, session_compact and the answer to a parked question, each shown as the human via Telegram", async () => {
    await withServer({}, async ({ base, sessionId, registry, prompts }) => {
      await writeRegistry()
      const key = await ownerKey(base)
      const viaPrompt = await call(base, key, "agent_prompt", { sessionId, prompt: "/compact" })
      expect(viaPrompt.status).toBe(200)
      const promptBody = await viaPrompt.text()
      expect(promptBody).not.toMatch(REFUSAL)
      expect(promptBody).not.toContain('"isError":true')
      const viaTool = await call(base, key, "session_compact", { sessionId })
      expect(viaTool.status).toBe(200)
      expect(await viaTool.text()).toContain("compactRequested")
      const desc = park(registry, sessionId)
      const answered = await call(base, key, "agent_prompt", { sessionId, prompt: "keep-going" })
      const answeredBody = await answered.text()
      expect(answeredBody).not.toMatch(REFUSAL)
      expect(answeredBody).not.toContain('"isError":true')
      expect(desc.awaitingInput).toBeFalsy()
      await vi.waitFor(() => expect(prompts().length).toBeGreaterThan(0))
      for (const row of prompts()) {
        expect(row.source).toBeUndefined()
        expect(JSON.stringify(row)).toContain("telegram")
      }
    })
  })

  it("tells a shared link's call the refusal's own sentence, since it is not the owner's", async () => {
    await withServer({}, async ({ base, sessionId }) => {
      await writeRegistry()
      // A link that only names a Telegram account is not the owner's: the sentence reaches the page.
      const { token } = mintAppLinkSessionToken({ appId: SC, claims: { sessionId, telegramUserId: OWNER }, ttlMs: 60_000, keyPath: join(dir, "app_link_hmac") })
      const res = await fetch(`${base}/apps/${APP}/tool-call`, {
        method: "POST",
        headers: { ...FORWARDED, "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ tool: "agent_prompt", args: { sessionId, prompt: "/compact" } }),
      })
      expect(await res.text()).toMatch(REFUSAL)
    })
  })

  it("is not given to a screen-only grant, an agent session's claim, a removed account or a guest, nor with the door off", async () => {
    await withServer({}, async ({ base, sessionId, registry }) => {
      await writeRegistry({ bindings: [binding("screen", { permissions: ["app.screen.open"] })] })
      const screen = await ownerKey(base)
      const refused = await call(base, screen, "agent_prompt", { sessionId, prompt: "/compact" })
      expect(refused.status).toBe(403)
      expect(await refused.json()).toEqual({ ok: false, error: "host_only" })

      await writeRegistry()
      const key = await ownerKey(base)
      expect((await call(base, key, "agent_prompt", { sessionId, prompt: "/compact" }, "?callerSessionId=sess_other")).status).toBe(403)
      park(registry, sessionId)
      await writeRegistry({ persons: [person("ada", { identities: [] })] })
      const removed = await call(base, key, "agent_prompt", { sessionId, prompt: "keep-going" })
      expect(removed.status).toBe(403)
      expect(registry.get(sessionId)!.awaitingInput).toBe(true)
      await expect(ownerKey(base)).rejects.toThrow()
    })
    await withServer({ door: false }, async ({ base, sessionId, registry }) => {
      const key = await ownerKey(base)
      park(registry, sessionId)
      const off = await call(base, key, "agent_prompt", { sessionId, prompt: "keep-going" })
      expect(off.status).toBe(403)
      expect(await off.json()).toEqual({ ok: false, error: "host_only" })
      expect(registry.get(sessionId)!.awaitingInput).toBe(true)
    })
  })

  it("restarts only an agent session from the page, on the row the handler resolves", async () => {
    await withServer({}, async ({ base, sessionId, registry }) => {
      await writeRegistry()
      const key = await ownerKey(base)
      const spawn = (label: string) => registry.spawnAgent({ workspaceSlug: "demo-app", cwd: "/tmp", agentSession: { sessionId: label, async *send() { yield { kind: "turn-end", reason: "completed" } }, async cancel() {}, async close() {} }, adapterSlug: "fake", label }).id
      const terminal = spawn("term")
      ;(registry.get(terminal) as { kind: string }).kind = "pty"
      const bornPty = spawn("born")
      ;(registry.get(bornPty) as { pty?: boolean }).pty = true
      const sentence = /terminal_restart.*paired browser/
      const refused = async (args: Record<string, unknown>) => (await (await call(base, key, "session_restart", args)).text())
      expect(await refused({ sessionId: terminal })).toMatch(sentence)
      expect(await refused({ idOrName: "term" })).toMatch(sentence)
      expect(await refused({ sessionId: " ", idOrName: "term" })).not.toContain("ptyEnabled")
      expect(await refused({ sessionId: bornPty })).toMatch(sentence)
      expect(await refused({ sessionId, preferNativeTerminal: true })).toMatch(sentence)
      // An agent session is not refused for being a terminal.
      expect(await refused({ sessionId })).not.toMatch(sentence)
      expect(await refused({ sessionId, preferNativeTerminal: false })).not.toMatch(sentence)
    })
  })
})
