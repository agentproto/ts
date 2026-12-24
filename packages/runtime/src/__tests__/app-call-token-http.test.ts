/**
 * The call token through the real path: a real HTTP server, a real session credential, `app_tool_call` over
 * `/mcp`, a real driver process that receives the token, and `POST /apps/call-proof` asked for while the call
 * runs. The session is named as proved only when the daemon proved it at the request that launched the call.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { mkdir, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import matter from "gray-matter"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { clearCallTokens, APP_CALL_TOKEN_ENV, APP_CALL_TOKEN_HEADER } from "../approvals/app-calls/tokens.js"
import { createCallGate } from "../approvals/call-gate/gate.js"
import { installCallGate } from "../approvals/call-gate/installed.js"
import { parseRulesBlock } from "../approvals/rules/parse.js"
import { createApprovalsEngine, type ApprovalsEngine } from "../approvals/engine.js"
import { UI_CARD_CHANNEL, WEB_CLICK_CHANNEL } from "../approvals/registry.js"
import { createSessionEventBus } from "../sessions/event-bus.js"
import { createAppRegistry } from "../apps/registry.js"
import { registerAppTools } from "../apps/tools.js"
import { createRuntimeEvents } from "../events.js"
import { startHttpServer } from "../http/http-server.js"
import { clearSessionCredentials, mintSessionToken, SESSION_TOKEN_HEADER } from "../sessions/credentials.js"
import { createSessionsRegistry } from "../sessions/sessions.js"
import { appToolModeTarget } from "../tool-mode/index.js"

const APP = "@example/notes"
let dir: string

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

async function writeManifest(kind: "tools" | "drivers", id: string, file: "TOOL.md" | "DRIVER.md", data: Record<string, unknown>): Promise<void> {
  const target = join(dir, ".agentproto", kind, id, file)
  await mkdir(join(target, ".."), { recursive: true })
  await writeFile(target, matter.stringify("", data), "utf8")
}

async function buildApp(): Promise<void> {
  const script = [
    'var fs = require("fs");',
    `var d = ${JSON.stringify(dir)};`,
    `var t = process.env.${APP_CALL_TOKEN_ENV} || null;`,
    // Atomic: written aside then renamed, so a reader never sees the file created and still empty.
    'fs.writeFileSync(d + "/token.tmp", t || "none"); fs.renameSync(d + "/token.tmp", d + "/token.txt");',
    'var iv = setInterval(function () {',
    '  if (!fs.existsSync(d + "/go")) return;',
    '  clearInterval(iv);',
    '  console.log(JSON.stringify({ has: t !== null }));',
    '}, 20);',
  ].join(" ")
  await writeManifest("tools", "send", "TOOL.md", {
    schema: "agentproto/tool/v1", id: "send", name: "Send", description: "Sends a note.", version: "1.0.0", approval: "auto",
    inputs: { type: "object", properties: {} },
    outputs: { type: "object", required: ["has"], properties: { has: { type: "boolean" } } },
  })
  await writeManifest("drivers", "send-cli", "DRIVER.md", {
    schema: "agentproto/driver/v1", id: "send-cli", name: "Send driver", description: "Records its token.", version: "1.0.0", kind: "cli",
    implements: [{ tool: "send", version: "*", metadata: { cli: { argv: ["-e", script], outputFormat: "json" } } }],
    metadata: { cli: { bin: process.execPath, sandbox: { env: { pass: [APP_CALL_TOKEN_ENV] } } } },
  })
}

async function until<T>(fn: () => T | undefined, ms = 8000): Promise<T> {
  const start = Date.now()
  for (;;) {
    const v = fn()
    if (v !== undefined) return v
    if (Date.now() - start > ms) throw new Error("timed out")
    await new Promise(r => setTimeout(r, 15))
  }
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "app-call-token-http-"))
  clearCallTokens()
  clearSessionCredentials()
  installCallGate(createCallGate({
    loadRules: async () => ({ input: { sealed: parseRulesBlock({ defaults: { rules: { [appToolModeTarget(APP, "send")]: "allow" } } }), unsealed: { state: "absent" } }, sealMissing: false }),
    chainOf: () => ({ agent: {}, launchers: [] }),
    attestedOperatorOf: () => undefined,
    findApprovalForCall: () => undefined,
  }))
})
afterEach(() => {
  installCallGate(undefined)
  clearCallTokens()
  clearSessionCredentials()
  rmSync(dir, { recursive: true, force: true })
})

/** Runs `fn` against a real server whose `/mcp` serves the app tools to the session the request names. */
async function withDaemon(fn: (base: string, engine: ApprovalsEngine) => Promise<void>): Promise<void> {
  await buildApp()
  const appRegistry = createAppRegistry()
  appRegistry.upsertApp({ appId: APP, dir, agents: [], workflows: [], unvalidatedAgentTools: [], ui: { path: join(dir, "index.html"), tools: ["send"] } })
  const registry = createSessionsRegistry({ persist: false, transcriptDir: join(dir, "sessions") })
  const engine = createApprovalsEngine({ homeDir: dir, sessionEvents: createSessionEventBus(), channels: [UI_CARD_CHANNEL, WEB_CLICK_CHANNEL] })
  const port = await freePort()
  const http = await startHttpServer({
    port,
    auth: { mode: "none" },
    mcpServerFactory: async (denyTools, callerSessionId) => {
      const server = new McpServer({ name: "main", version: "0" })
      registerAppTools(server, {
        registry, appRegistry,
        listRegisteredToolIds: async () => ["send"],
        dispatchTool: async () => ({}),
        ...(callerSessionId ? { callerSessionId } : {}),
        ...(denyTools ? { denyTools } : {}),
        loadCatalogConfig: async () => ({ catalog: { defaultSource: false as const } }),
      })
      return server
    },
    conversations: { async open() {}, async appendTurn() {}, async read() { return { meta: {} as never, turns: [] } }, async list() { return [] }, pathFor: (id: string) => id },
    events: createRuntimeEvents(),
    heartbeat: { start() {}, stop() {}, async fireNow() {} },
    sessions: registry,
    approvals: engine,
    meta: { workspace: process.cwd(), registered: [] },
  })
  try {
    await fn(`http://127.0.0.1:${port}`, engine)
  } finally {
    await http.stop()
    engine.dispose()
    registry.shutdown()
  }
}

/** One `app_tool_call` over `/mcp`; resolves with the proof answer asked for while the driver is still running. */
async function callAndAskProof(base: string, claim: string, headers: Record<string, string>, ask: "proof" | "request" = "proof"): Promise<{ status: number; body: Record<string, unknown> }> {
  const client = new Client({ name: "c", version: "0" })
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp?callerSessionId=${claim}`), { requestInit: { headers } }))
  const pending = client.callTool({ name: "app_tool_call", arguments: { appId: APP, tool: "send", args: {} } })
  const token = await until(() => (existsSync(join(dir, "token.txt")) ? readFileSync(join(dir, "token.txt"), "utf8") || undefined : undefined))
  expect(token).toMatch(/^apct_/)
  const res = ask === "proof"
    ? await fetch(`${base}/apps/call-proof`, { method: "POST", headers: { "content-type": "application/json", [APP_CALL_TOKEN_HEADER]: token }, body: "{}" })
    : await fetch(`${base}/approvals`, { method: "POST", headers: { "content-type": "application/json", [APP_CALL_TOKEN_HEADER]: token }, body: JSON.stringify({ kind: "send-draft", title: "Send the draft", payload: { id: 1 }, wake: { sessionId: claim } }) })
  const answer = { status: res.status, body: (await res.json()) as Record<string, unknown> }
  writeFileSync(join(dir, "go"), "")
  const done = await pending
  expect((done as { isError?: boolean }).isError).toBeFalsy()
  await client.close()
  return answer
}

describe("the proof of a written rule, asked for during a real app_tool_call", () => {
  it("names the session when the request carried its real credential", async () => {
    await withDaemon(async base => {
      const answer = await callAndAskProof(base, "sess_real", { [SESSION_TOKEN_HEADER]: mintSessionToken("sess_real") })
      expect(answer).toMatchObject({ status: 200, body: { proof: "rule", decidedBy: "rule", session: { proved: true, id: "sess_real" } } })
    })
  })

  it("does not name a session that was only declared", async () => {
    await withDaemon(async base => {
      const answer = await callAndAskProof(base, "sess_claimed", {})
      expect(answer.status).toBe(200)
      expect(answer.body.session).toEqual({ proved: false, note: expect.any(String) })
      expect(JSON.stringify(answer.body)).not.toContain("sess_claimed")
    })
  })

  it("does not name the session of a credential that belongs to another one", async () => {
    await withDaemon(async base => {
      const answer = await callAndAskProof(base, "sess_claimed", { [SESSION_TOKEN_HEADER]: mintSessionToken("sess_other") })
      expect(answer.body.session).toMatchObject({ proved: false })
      expect(JSON.stringify(answer.body)).not.toContain("sess_other")
    })
  })
})

describe("a request opened with the token, during a real app_tool_call", () => {
  it("is the real session's own request when its credential proved the session at launch", async () => {
    await withDaemon(async (base, engine) => {
      const answer = await callAndAskProof(base, "sess_real", { [SESSION_TOKEN_HEADER]: mintSessionToken("sess_real") }, "request")
      expect(answer).toMatchObject({ status: 201, body: { requestedBy: { sessionId: "sess_real" }, source: { type: "app", id: APP, verified: true }, attestation: { session: { proved: true, id: "sess_real" } } } })
      expect(engine.list().length).toBe(1)
    })
  })

  it("is the operator's, with no session named as proved, when the session was only declared", async () => {
    await withDaemon(async (base, engine) => {
      const answer = await callAndAskProof(base, "sess_claimed", {}, "request")
      expect(answer).toMatchObject({ status: 201, body: { requestedBy: { operator: true }, attestation: { app: "verified", session: { proved: false } }, wakeIgnored: { reason: "unproven_session" } } })
      expect(JSON.stringify(answer.body.attestation)).not.toContain("sess_claimed")
      expect(engine.list().length).toBe(1)
    })
  })
})

/** One real `app_tool_call` on `/mcp`; `fn` runs with the token while the driver is still running. */
async function inCall<T>(base: string, claim: string, headers: Record<string, string>, fn: (token: string) => Promise<T>): Promise<T> {
  rmSync(join(dir, "token.txt"), { force: true })
  rmSync(join(dir, "go"), { force: true })
  const client = new Client({ name: "c", version: "0" })
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp?callerSessionId=${claim}`), { requestInit: { headers } }))
  const pending = client.callTool({ name: "app_tool_call", arguments: { appId: APP, tool: "send", args: {} } })
  const token = await until(() => (existsSync(join(dir, "token.txt")) ? readFileSync(join(dir, "token.txt"), "utf8") || undefined : undefined))
  try {
    return await fn(token)
  } finally {
    writeFileSync(join(dir, "go"), "")
    await pending
    await client.close()
  }
}

describe("open, decide, consume: the whole way, by the real server", () => {
  const send = (base: string, path: string, token: string, payload: Record<string, unknown>) =>
    fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json", [APP_CALL_TOKEN_HEADER]: token }, body: JSON.stringify(payload) }).then(async r => ({ status: r.status, json: (await r.json()) as Record<string, unknown> }))
  const openIn = (base: string, token: string, n: number) => send(base, "/approvals", token, { kind: "send-draft", title: `Send draft ${n}`, payload: { n } })
  const consumeIn = (base: string, token: string, id: string, payload: unknown) => send(base, `/approvals/${id}/consume`, token, { payload })
  const yes = (engine: ApprovalsEngine, id: string) => engine.decideByChannel(id, "approve", WEB_CLICK_CHANNEL, { ipAddress: "127.0.0.1", userAgent: "test" })

  it("in one call: consumed once, never twice, never with another content", async () => {
    await withDaemon(async (base, engine) => {
      const creds = { [SESSION_TOKEN_HEADER]: mintSessionToken("sess_real") }
      await inCall(base, "sess_real", creds, async token => {
        const a = await openIn(base, token, 1)
        const b = await openIn(base, token, 2)
        expect(a.json.requestedBy).toEqual({ sessionId: "sess_real" })
        await yes(engine, a.json.id as string)
        await yes(engine, b.json.id as string)
        expect(await consumeIn(base, token, b.json.id as string, { n: 3 })).toMatchObject({ status: 400, json: { error: "payload_mismatch" } })
        expect(await consumeIn(base, token, a.json.id as string, { n: 1 })).toMatchObject({ status: 200, json: { status: "consumed" } })
        expect(await consumeIn(base, token, a.json.id as string, { n: 1 })).toMatchObject({ status: 409, json: { error: "approval_already_consumed" } })
        expect(await consumeIn(base, token, b.json.id as string, { n: 2 })).toMatchObject({ status: 200 })
      })
    })
  })

  it("in two successive calls of the same session: opened in the first, consumed in the second", async () => {
    await withDaemon(async (base, engine) => {
      const creds = { [SESSION_TOKEN_HEADER]: mintSessionToken("sess_real") }
      const id = await inCall(base, "sess_real", creds, async token => (await openIn(base, token, 1)).json.id as string)
      await yes(engine, id)
      await inCall(base, "sess_real", creds, async token => {
        expect(await consumeIn(base, token, id, { n: 1 })).toMatchObject({ status: 200, json: { consumedBy: { sessionId: "sess_real" } } })
      })
    })
  })

  it("another session's call does not consume it", async () => {
    await withDaemon(async (base, engine) => {
      const id = await inCall(base, "sess_real", { [SESSION_TOKEN_HEADER]: mintSessionToken("sess_real") }, async token => (await openIn(base, token, 1)).json.id as string)
      await yes(engine, id)
      await inCall(base, "sess_two", { [SESSION_TOKEN_HEADER]: mintSessionToken("sess_two") }, async token => {
        expect(await consumeIn(base, token, id, { n: 1 })).toMatchObject({ status: 403, json: { error: "not_requester" } })
      })
      expect(engine.get(id)?.status).toBe("approved")
    })
  })
})
