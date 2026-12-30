/**
 * A prompt sent from Session Chat opened through Telegram with the owner key is
 * the owner's. Real: the server, the entry routes, the link gate, the MCP
 * dispatch and the session. Faked: the signer of the Telegram proof and the agent.
 */

import { afterEach, describe, expect, it, vi } from "vitest"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { existsSync, readFileSync } from "node:fs"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"

import { registerAgentTools } from "../agent-tools.js"
import { initDataRoot } from "../apps/data-markers.js"
import { mintAppLinkSessionToken, resetAppLinkSigningKeyCacheForTests } from "../apps/link-token.js"
import { mintButtonValue } from "../apps/owner-opening/button-value.js"
import { createAppRegistry } from "../apps/registry.js"
import type { ConversationStore } from "../conversations/conversations.js"
import { createRuntimeEvents } from "../events.js"
import type { HeartbeatRunner } from "../automation/heartbeat.js"
import { startHttpServer } from "../http/http-server.js"
import { createSessionsRegistry, type AgentSessionLike } from "../sessions/sessions.js"
import { inProcessTools } from "../tools/guarded-call/in-process-tools.js"
import { sessionEventsPath } from "../transcripts/transcript-writer.js"
import { newTestTelegramKeys, proofFields, signProof } from "./helpers/telegram-ed25519-fixture.js"

const BOT = "7000000001"
const OWNER = "42"
const SC = "@agentproto/session-chat"
const APP = encodeURIComponent(SC)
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

const conversations = { async open() {}, async appendTurn() {}, async read() { return { meta: {}, turns: [] } }, async list() { return [] }, pathFor: (id: string) => id } as never as ConversationStore
const heartbeat: HeartbeatRunner = { start() {}, stop() {}, async fireNow() {} }

describe("sender of a prompt sent through a session link", () => {
  let dir = ""
  const savedHome = process.env.AGENTPROTO_HOME

  afterEach(async () => {
    if (savedHome === undefined) delete process.env.AGENTPROTO_HOME
    else process.env.AGENTPROTO_HOME = savedHome
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    resetAppLinkSigningKeyCacheForTests()
  })

  async function withServer(fn: (ctx: { base: string; sessionId: string; registry: ReturnType<typeof createSessionsRegistry>; source: () => Promise<unknown> }) => Promise<void>): Promise<void> {
    dir = await mkdtemp(join(tmpdir(), "agentproto-link-sender-"))
    await mkdir(join(dir, "home"), { recursive: true })
    process.env.AGENTPROTO_HOME = join(dir, "home")
    initDataRoot(join(dir, "home", "app-data"))
    await writeFile(join(dir, "home", "config.json"), JSON.stringify({ apps: { ownerOpening: { enabled: true, telegramIds: [OWNER], telegramBotIds: [BOT] } } }))
    await writeFile(join(dir, "ui.html"), "<!doctype html><html><body></body></html>")
    const apps = createAppRegistry()
    apps.upsertApp({ appId: SC, dir, agents: [], workflows: [], unvalidatedAgentTools: [], ui: { path: join(dir, "ui.html"), tools: ["agent_prompt"], toolScope: { agent_prompt: { sessionId: "$link.sessionId" } } } } as never)
    const sessions = createSessionsRegistry({ persist: false, transcriptDir: dir })
    const agent: AgentSessionLike = { sessionId: "acp", async *send() { yield { kind: "turn-end", reason: "completed" } }, async cancel() {}, async close() {} }
    const sessionId = sessions.spawnAgent({ workspaceSlug: "demo-app", cwd: "/tmp", agentSession: agent, adapterSlug: "fake", label: "worker" }).id
    const mcpServerFactory = async () => {
      const server = new McpServer({ name: "link-sender", version: "0" })
      registerAgentTools(server, { registry: sessions, noCallerIdentity: "accept" })
      return server
    }
    // The daemon's own dispatch for a page's tool call: an in-process MCP client.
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
    const source = async () => {
      const read = () => {
        const p = sessionEventsPath(sessionId, dir)
        const lines = existsSync(p) ? readFileSync(p, "utf8").split("\n").filter(Boolean) : []
        return lines.map(l => JSON.parse(l) as { kind: string; source?: string }).filter(r => r.kind === "user-prompt")
      }
      await vi.waitFor(() => expect(read()).toHaveLength(1))
      return read()[0]!.source
    }
    try {
      await fn({ base: `http://127.0.0.1:${port}`, sessionId, registry: sessions, source })
    } finally {
      await http.stop()
      sessions.shutdown()
    }
  }

  const post = (base: string, path: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(`${base}${path}`, { method: "POST", headers: { ...FORWARDED, origin: base, "content-type": "application/json", ...headers }, body: JSON.stringify(body) })

  async function ownerLink(base: string, sessionId: string): Promise<string> {
    const button = mintButtonValue({ app: SC, account: OWNER, bot: BOT, exp: Math.floor(Date.now() / 1000) + 600, epoch: 0 }, join(dir, "button-key"))
    const initData = signProof({ ...proofFields({ userId: 42 }), query_id: "h1" }, BOT, keys)
    const { code } = (await (await post(base, `/apps/${APP}/open/telegram/exchange`, { initData, button })).json()) as { code: string }
    const { key } = (await (await post(base, `/apps/${APP}/open/telegram/key`, { code })).json()) as { key: string }
    const res = await post(base, `/apps/${APP}/open/telegram/session-link`, { sessionId }, { "x-agentproto-owner-key": key })
    const body = (await res.json()) as { token?: string }
    expect(body, `session-link ${res.status} ${JSON.stringify(body)}`).toHaveProperty("token")
    return body.token!
  }

  const prompt = (base: string, token: string, sessionId: string, extra: Record<string, unknown> = {}) =>
    fetch(`${base}/apps/${APP}/tool-call`, {
      method: "POST",
      headers: { ...FORWARDED, "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ tool: "agent_prompt", args: { sessionId, prompt: "carry on", ...extra } }),
    })

  it("is the owner's when the link was obtained with the owner key", async () => {
    await withServer(async ({ base, sessionId, source }) => {
      const token = await ownerLink(base, sessionId)
      expect((await prompt(base, token, sessionId)).status).toBe(200)
      expect(await source()).toBeUndefined()
    })
  })

  it("is unknown through an ordinary link that only names a Telegram user, whatever the call says", async () => {
    await withServer(async ({ base, sessionId, source }) => {
      const { token } = mintAppLinkSessionToken({ appId: SC, claims: { sessionId, telegramUserId: OWNER }, ttlMs: 60_000, keyPath: join(dir, "app_link_hmac") })
      expect((await prompt(base, token, sessionId, { ownerKeyBound: "1", source: "user" })).status).toBe(200)
      expect(await source()).toBe("unknown")
    })
  })

  it("is the owner's through a chat link whose verified Telegram account is in the owner list and an owner bot", async () => {
    await withServer(async ({ base, sessionId, source }) => {
      const { token } = mintAppLinkSessionToken({ appId: SC, claims: { sessionId, telegramUserId: OWNER, authBot: "default" }, ttlMs: 60_000, keyPath: join(dir, "app_link_hmac") })
      expect((await prompt(base, token, sessionId)).status).toBe(200)
      expect(await source()).toBeUndefined()
    })
  })

  it("stays unknown for a chat link from another account or another bot", async () => {
    await withServer(async ({ base, sessionId, source }) => {
      const other = mintAppLinkSessionToken({ appId: SC, claims: { sessionId, telegramUserId: "99", authBot: "default" }, ttlMs: 60_000, keyPath: join(dir, "app_link_hmac") }).token
      expect((await prompt(base, other, sessionId)).status).toBe(200)
      expect(await source()).toBe("unknown")
    })
    await withServer(async ({ base, sessionId, source }) => {
      const wrongBot = mintAppLinkSessionToken({ appId: SC, claims: { sessionId, telegramUserId: OWNER, authBot: "other" }, ttlMs: 60_000, keyPath: join(dir, "app_link_hmac") }).token
      expect((await prompt(base, wrongBot, sessionId)).status).toBe(200)
      expect(await source()).toBe("unknown")
    })
  })

  it("lets the owner's chat link answer a parked context question on a reserved session, not someone else's", async () => {
    await withServer(async ({ base, sessionId, registry }) => {
      const desc = registry.get(sessionId)!
      desc.contextContinuity = { mode: "manual", compactRequiresOperator: true } as never
      const park = () => {
        desc.awaitingInput = true
        desc.awaitingQuestion = {
          source: "structured",
          text: "Context is at 80%. Continue fresh to avoid losing continuity?",
          options: ["continue-fresh", "keep-going"],
        }
      }
      const owner = mintAppLinkSessionToken({ appId: SC, claims: { sessionId, telegramUserId: OWNER, authBot: "default" }, ttlMs: 60_000, keyPath: join(dir, "app_link_hmac") }).token
      park()
      const ownerRes = await fetch(`${base}/apps/${APP}/tool-call`, {
        method: "POST",
        headers: { ...FORWARDED, "content-type": "application/json", authorization: `Bearer ${owner}` },
        body: JSON.stringify({ tool: "agent_prompt", args: { sessionId, prompt: "keep-going" } }),
      })
      expect(ownerRes.status).toBe(200)
      expect(desc.awaitingInput).toBeFalsy()

      park()
      const other = mintAppLinkSessionToken({ appId: SC, claims: { sessionId, telegramUserId: "99", authBot: "default" }, ttlMs: 60_000, keyPath: join(dir, "app_link_hmac") }).token
      const otherRes = await fetch(`${base}/apps/${APP}/tool-call`, {
        method: "POST",
        headers: { ...FORWARDED, "content-type": "application/json", authorization: `Bearer ${other}` },
        body: JSON.stringify({ tool: "agent_prompt", args: { sessionId, prompt: "keep-going" } }),
      })
      expect(otherRes.status).toBe(200)
      expect(await otherRes.text()).toContain("reserves compaction to the operator")
      expect(desc.awaitingInput).toBe(true)
    })
  })
})
