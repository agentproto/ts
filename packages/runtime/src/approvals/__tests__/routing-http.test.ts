/**
 * The operator HTTP routes over `approvals.routing`
 * (`approvals/routing-http.ts`): the token gate, the U-4a validation on
 * every write, the hash-chained audit event, and the explain resolution.
 * Every test binds `AGENTPROTO_HOME` to a temp dir: nothing here touches
 * the real `~/.agentproto`.
 */

import { describe, expect, it, beforeEach, afterEach } from "vitest"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { IncomingMessage, ServerResponse } from "node:http"

import { createApprovalsEngine } from "../engine.js"
import { createSessionEventBus } from "../../sessions/event-bus.js"
import { createRuntimeEvents } from "../../events.js"
import { loadConfig, saveConfig } from "../../config/config.js"
import { configSet, type ConfigToolsDeps } from "../../config/config-tools.js"
import { APPROVAL_ROUTING_CONFIG_KEY } from "../../reach/approval-routing.js"
import { handleApprovalRouting } from "../routing-http.js"

const TOKEN = "test-daemon-token"

let dir: string
let engine: ReturnType<typeof createApprovalsEngine>

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "agp-routing-http-"))
  process.env.AGENTPROTO_HOME = dir
  engine = createApprovalsEngine({
    homeDir: join(dir, "approvals"),
    sessionEvents: createSessionEventBus(),
  })
})

afterEach(async () => {
  delete process.env.AGENTPROTO_HOME
  await rm(dir, { recursive: true, force: true })
})

function fakeReq(method: string, path: string, body: unknown, token?: string): IncomingMessage {
  const payload = body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body))
  const headers: Record<string, string> = { ...(token ? { authorization: `Bearer ${token}` } : {}) }
  return {
    method,
    headers,
    url: path,
    socket: { remoteAddress: "127.0.0.1" },
    [Symbol.asyncIterator]: async function* () {
      if (payload.length > 0) yield payload
    },
  } as unknown as IncomingMessage
}

interface FakeRes {
  status: number
  body: Record<string, unknown> | undefined
}

function fakeRes(): ServerResponse & FakeRes {
  const res = {
    status: 0,
    body: undefined as Record<string, unknown> | undefined,
    writeHead(status: number): void {
      res.status = status
    },
    end(raw?: unknown): void {
      res.body = typeof raw === "string" && raw.length > 0 ? (JSON.parse(raw) as Record<string, unknown>) : undefined
    },
  }
  return res as unknown as ServerResponse & FakeRes
}

async function call(
  method: string,
  path: string,
  body?: unknown,
  token: string | undefined = TOKEN,
): Promise<{ handled: boolean; res: ServerResponse & FakeRes }> {
  const res = fakeRes()
  const handled = await handleApprovalRouting(fakeReq(method, path, body, token), res, path, engine, { token: TOKEN })
  return { handled, res }
}

async function writeConfig(value: unknown): Promise<void> {
  await saveConfig(value as never, join(dir, "config.json"))
}

async function readConfig(): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(join(dir, "config.json"), "utf8")) as Record<string, unknown>
}

async function readAuditChain(): Promise<Array<Record<string, unknown>>> {
  const raw = await readFile(join(dir, "approvals", "audit", "audit-log.jsonl"), "utf8")
  return raw
    .split("\n")
    .filter(line => line.trim() !== "")
    .map(line => JSON.parse(line) as Record<string, unknown>)
}

const ROUTE = [{ id: "owner-tg", kind: "telegram" }]

/** The routing table as the file stores it, nested under `approvals`. */
async function storedRouting(): Promise<Record<string, Record<string, Record<string, unknown>>>> {
  const cfg = (await readConfig()).approvals as Record<string, unknown> | undefined
  return (cfg?.routing ?? {}) as Record<string, Record<string, Record<string, unknown>>>
}

describe("POST /approvals/routing/<target> on a config.json that cannot be read", () => {
  it("answers 409 config_unreadable and leaves the file exactly as it was", async () => {
    const { writeFile } = await import("node:fs/promises")
    for (const content of ['{ "approvals": { "routing": ', "[1]", "null", ""]) {
      await writeFile(join(dir, "config.json"), content)
      const { res } = await call("POST", "/approvals/routing/app%3Acrm%2Fsend_mail", { channels: ["owner-tg"] })
      expect(res.status, content).toBe(409)
      expect(res.body?.error).toBe("config_unreadable")
      expect(JSON.stringify(res.body)).not.toContain("approvals\": {")
      expect(await readFile(join(dir, "config.json"), "utf8")).toBe(content)
    }
  })
})

describe("POST /approvals/routing/<target>", () => {
  it("refuses a write with a mismatched bearer token, before anything changes", async () => {
    await writeConfig({ approvals: { routing: {} } })
    const before = await readConfig()
    const { handled, res } = await call("POST", "/approvals/routing/app%3Acrm%2Fsend_mail", { channels: ["owner-tg"] }, "wrong-token")
    expect(handled).toBe(true)
    expect(res.status).toBe(401)
    expect(res.body?.error).toBe("unauthorized")
    expect(await readConfig()).toEqual(before)
  })

  it("a write waits for the configuration lock: nothing reaches the file while another writer holds it", async () => {
    await writeConfig({ approvals: { routing: {} }, reach: { routes: { owner: ROUTE } } })
    const { withConfigLock } = await import("../../config/config-lock.js")
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    let entered!: () => void
    const inside = new Promise<void>(resolve => { entered = resolve })
    const holder = withConfigLock(join(dir, "config.json"), async () => { entered(); await gate })
    await inside
    const pending = call("POST", "/approvals/routing/app%3Acrm%2Fsend_mail", { channels: ["owner-tg"], urgency: "high", ttlMs: 60_000, onUndelivered: "deny" })
    await new Promise(resolve => setTimeout(resolve, 200))
    expect(await storedRouting()).toEqual({})
    release()
    await holder
    expect((await pending).res.status).toBe(200)
    expect(await storedRouting()).toMatchObject({ owner: { "app:crm/send_mail": { channels: ["owner-tg"] } } })
  })

  it("a valid write persists the line and appends one audit event in the chain", async () => {
    await writeConfig({ approvals: { routing: {} }, reach: { routes: { owner: ROUTE } } })
    const { res } = await call("POST", "/approvals/routing/app%3Acrm%2Fsend_mail", { channels: ["owner-tg"], urgency: "high", ttlMs: 60_000, onUndelivered: "deny" })
    expect(res.status).toBe(200)
    expect(res.body?.ok).toBe(true)
    expect(await storedRouting()).toEqual({
      owner: { "app:crm/send_mail": { channels: ["owner-tg"], urgency: "high", ttlMs: 60_000, onUndelivered: "deny" } },
    })
    const chain = await readAuditChain()
    const routingEvents = chain.filter(e => typeof e.action === "string" && String(e.action).startsWith("approval.routing_"))
    expect(routingEvents).toHaveLength(1)
    expect(routingEvents[0]).toMatchObject({
      actorKind: "operator",
      entityType: "approval_routing",
      entityId: "owner.app:crm/send_mail",
      action: "approval.routing_set",
    })
    expect((routingEvents[0]!.payload as Record<string, unknown>).previous).toBeUndefined()
    expect((routingEvents[0]!.payload as Record<string, unknown>).next).toEqual({
      channels: ["owner-tg"],
      urgency: "high",
      ttlMs: 60_000,
      onUndelivered: "deny",
    })
  })

  it("a write refused by the validator (channels on a bypass line) changes nothing and audits nothing", async () => {
    await writeConfig({
      approvals: { routing: {} },
      tools: { modes: { "app:crm/send_mail": { mode: "bypass" } } },
      reach: { routes: { owner: ROUTE } },
    })
    const { res } = await call("POST", "/approvals/routing/app%3Acrm%2Fsend_mail", { channels: ["owner-tg"] })
    expect(res.status).toBe(400)
    expect(res.body?.error).toBe("invalid_routing")
    expect(String(res.body?.message)).toMatch(/channels are refused on a bypass line/)
    expect(await storedRouting()).toEqual({})
    await expect(readFile(join(dir, "approvals", "audit", "audit-log.jsonl"))).rejects.toThrow()
  })

  it("a channel absent from the principal's route is a warning and the saved line drops it", async () => {
    await writeConfig({ approvals: { routing: {} }, reach: { routes: { owner: ROUTE } } })
    const { res } = await call("POST", "/approvals/routing/app%3Acrm%2Fsend_mail", { channels: ["gone", "owner-tg"] })
    expect(res.status).toBe(200)
    expect(String(res.body?.warnings ?? "")).toMatch(/"gone" not present/)
    expect((await storedRouting()).owner).toEqual({
      "app:crm/send_mail": { channels: ["owner-tg"] },
    })
  })

  it("a partial set merges over the existing line instead of replacing it", async () => {
    await writeConfig({
      approvals: { routing: { owner: { "app:crm/send_mail": { channels: ["owner-tg"], urgency: "high" } } } },
      reach: { routes: { owner: ROUTE } },
    })
    const { res } = await call("POST", "/approvals/routing/app%3Acrm%2Fsend_mail", { ttlMs: 30_000 })
    expect(res.status).toBe(200)
    expect(await storedRouting()).toEqual({
      owner: { "app:crm/send_mail": { channels: ["owner-tg"], urgency: "high", ttlMs: 30_000 } },
    })
  })

  it("unset removes the line and audits the removal", async () => {
    await writeConfig({
      approvals: { routing: { owner: { "app:crm/send_mail": { channels: ["owner-tg"] } } } },
      reach: { routes: { owner: ROUTE } },
    })
    const { res } = await call("POST", "/approvals/routing/app%3Acrm%2Fsend_mail", { unset: true })
    expect(res.status).toBe(200)
    expect((await storedRouting()).owner).toEqual({})
    const chain = await readAuditChain()
    expect(chain.some(e => e.action === "approval.routing_unset")).toBe(true)
  })
})

describe("GET /approvals/routing/explain/<target>", () => {
  it("answers with the priority level that gave the line", async () => {
    await writeConfig({
      approvals: {
        routing: {
          owner: {
            "app:crm/send_mail": { channels: ["owner-tg"], urgency: "high" },
            "app:crm/*": { channels: ["prefix-tg"] },
            default: { channels: ["default-tg"] },
          },
        },
      },
      reach: { routes: { owner: ROUTE } },
    })
    const exact = await call("GET", `/approvals/routing/explain/${encodeURIComponent("app:crm/send_mail")}`)
    expect(exact.res.status).toBe(200)
    expect(exact.res.body).toMatchObject({ source: "user-tool", matchedKey: "app:crm/send_mail", resolved: { channels: ["owner-tg"], urgency: "high" } })

    const prefix = await call("GET", `/approvals/routing/explain/${encodeURIComponent("app:crm/other")}`)
    expect(prefix.res.body).toMatchObject({ source: "user-prefix", matchedKey: "app:crm/*" })

    const global = await call("GET", `/approvals/routing/explain/${encodeURIComponent("agentproto/file_write")}`)
    expect(global.res.body).toMatchObject({ source: "user-default", matchedKey: "default" })

    // A principal with no block falls back to the session chat surface only.
    const none = await call("GET", `/approvals/routing/explain/${encodeURIComponent("app:crm/send_mail")}?principal=accountant`)
    expect(none.res.body).toMatchObject({ principal: "accountant", source: "none", resolved: { channels: [] } })
  })
})

describe("config_set refuses the routing key", () => {
  it("approvals.routing is not a writable key: config_set refuses it", async () => {
    await writeConfig({})
    const deps: ConfigToolsDeps = {
      loadCfg: () => loadConfig(join(dir, "config.json")),
      saveCfg: next => saveConfig(next, join(dir, "config.json")),
      configPath: () => join(dir, "config.json"),
      bootConfig: {} as never,
      events: createRuntimeEvents(),
    }
    const refused = await configSet({ key: APPROVAL_ROUTING_CONFIG_KEY, value: { owner: { default: { channels: ["x"] } } } }, deps)
    expect(refused.ok).toBe(false)
    expect(refused).toMatchObject({ error: "unknown_key" })
  })
})
