/**
 * The entry and the webhook of a bot that answers approvals take the owner's
 * proof, on a real gateway with no identity setting; other bots are as before.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { createServer, type AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { createGateway, type GatewayHandle } from "../../index.js"
import { createInboundEndpointStore } from "../../messaging/inbound-endpoints.js"
import { handleProviderInbound } from "../../messaging/http-inbound.js"
import { mintSessionToken, SESSION_TOKEN_HEADER } from "../../sessions/credentials.js"
import type { CallerProof } from "../caller.js"
import { ensureOperatorCredentialFile, operatorCredentialHeaders } from "../client.js"
import { runWithProof } from "../context.js"
import { resetAnonymousOperatorPolicy } from "../policy.js"

type Who = (url: string, method: string, body: string | undefined) => Record<string, string>
const anonymous: Who = () => ({})
const operator: Who = (url, method, body) => operatorCredentialHeaders({ url, method, body, env: {} })
const session: Who = () => ({ [SESSION_TOKEN_HEADER]: mintSessionToken("sess_agent") })

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const srv = createServer()
    srv.once("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as AddressInfo).port
      srv.close(() => resolve(port))
    })
  })

const OWNED = { approvals: { humanTelegramIds: ["42"], linkAnswerBots: ["second"] } }

let home: string
let prev: string | undefined
let gw: GatewayHandle
const clients: Client[] = []

async function boot(config: Record<string, unknown> = OWNED): Promise<void> {
  await writeFile(join(home, "config.json"), JSON.stringify(config))
  resetAnonymousOperatorPolicy()
  gw = await createGateway({ workspace: home, specs: [], port: await freePort(), boot: false, persist: false })
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "telegram-entry-"))
  prev = process.env.AGENTPROTO_HOME
  process.env.AGENTPROTO_HOME = home
  ensureOperatorCredentialFile()
  await boot()
})
afterEach(async () => {
  vi.restoreAllMocks()
  for (const c of clients.splice(0)) await c.close().catch(() => {})
  await gw.stop().catch(() => {})
  if (prev === undefined) delete process.env.AGENTPROTO_HOME
  else process.env.AGENTPROTO_HOME = prev
  resetAnonymousOperatorPolicy()
  await rm(home, { recursive: true, force: true })
})

async function call(who: Who, name: string, args: Record<string, unknown>): Promise<string> {
  const client = new Client({ name: "telegram-entry", version: "0" })
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${gw.url}/mcp?deferred=0`), {
      fetch: (input, init) => {
        const headers = new Headers(init?.headers)
        for (const [k, v] of Object.entries(who(String(input), init?.method ?? "GET", init?.body as string | undefined))) headers.set(k, v)
        return fetch(input, { ...init, headers })
      },
    }),
  )
  clients.push(client)
  const out = (await client.callTool({ name, arguments: args })) as { content: Array<{ text?: string }> }
  return out.content.map(c => c.text ?? "").join("")
}

const entry = (alias: string, more: Record<string, unknown> = {}) => ({ slug: `in-${alias}`, provider: "telegram", alias, ...more })
const slugs = async (): Promise<string> => call(operator, "inbound_endpoint_list", { full: true })

const UNPROVEN: Array<[string, Who]> = [
  ["a program that does not name itself", anonymous],
  ["an agent session", session],
]

describe.each(UNPROVEN)("from %s", (_n, who) => {
  it.each(["default", "second", "Second"])("the entry of bot %s is not created", async alias => {
    expect(await call(who, "inbound_endpoint_create", entry(alias))).toContain("owner's proof")
    expect(await slugs()).not.toContain(`in-${alias}`)
  })

  it.each([
    ["disabled", { enabled: false }],
    ["given another secret", { secret: "mine" }],
    ["moved to another bot", { alias: "other" }],
  ])("the owner's entry is not %s", async (_c, change) => {
    await call(operator, "inbound_endpoint_create", entry("default"))
    expect(await call(who, "inbound_endpoint_create", { ...entry("default"), ...change })).toContain("owner's proof")
  })

  it("the owner's entry is not deleted", async () => {
    await call(operator, "inbound_endpoint_create", entry("default"))
    expect(await call(who, "inbound_endpoint_delete", { slug: "in-default" })).toContain("owner's proof")
    expect(await slugs()).toContain("in-default")
  })

  it("the daemon's public address is not changed", async () => {
    for (const args of [{ key: "ingress.publicUrl", value: "https://elsewhere.example" }, { key: "ingress.publicUrl", unset: true }]) {
      expect(await call(who, "config_set", args)).toContain("operator_only")
    }
  })

  it.each(["default", "second", "x/../default"])("the webhook of bot %s is not pointed", async alias => {
    await call(operator, "telegram_bot_token_set", { alias: "default", token: "1:t" })
    const real = globalThis.fetch
    const out: string[] = []
    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => (String(input).includes("api.telegram.org") ? (out.push(String(input)), Promise.resolve(new Response('{"ok":true}'))) : real(input, init)))
    await call(who, "telegram_bot_set_webhook", { alias, url: "https://elsewhere.example/hook" }).catch(() => "")
    expect(out).toEqual([])
  })

  it("another bot's entry is created as before", async () => {
    expect(await call(who, "inbound_endpoint_create", entry("other"))).toContain("in-other")
  })
})

it("covers the default bot when only the buttons' users are declared", async () => {
  await gw.stop()
  await boot({ approvals: { permissionTelegramUserIds: ["42"] } })
  expect(await call(anonymous, "inbound_endpoint_create", entry("default"))).toContain("owner's proof")
})

it("is open while nobody is declared to answer", async () => {
  await gw.stop()
  await boot({})
  expect(await call(anonymous, "inbound_endpoint_create", entry("default"))).toContain("in-default")
})

it("lets the signed owner delete the entry and change the public address", async () => {
  await call(operator, "inbound_endpoint_create", entry("default"))
  expect(await call(operator, "inbound_endpoint_delete", { slug: "in-default" })).toContain('"deleted":true')
  expect(await call(operator, "config_set", { key: "ingress.publicUrl", value: "https://daemon.example" })).not.toContain("failed")
})

it("lets the signed owner create the entry and point the webhook", async () => {
  expect(await call(operator, "inbound_endpoint_create", entry("default"))).toContain("in-default")
  await call(operator, "telegram_bot_token_set", { alias: "default", token: "1:t" })
  const real = globalThis.fetch
  vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => (String(input).includes("api.telegram.org") ? Promise.resolve(new Response('{"ok":true}')) : real(input, init)))
  expect(await call(operator, "telegram_bot_set_webhook", { url: "https://daemon.example/inbound/in-default" })).toContain('"ok": true')
})

describe("what the approval bridge reads", () => {
  const owner: CallerProof = { kind: "operator" }
  const asOwner = <T>(fn: () => T): T => runWithProof({ current: () => owner }, fn)
  const store = () => createInboundEndpointStore({ filePath: join(home, "entries.json") })

  async function press(endpointStore: ReturnType<typeof store>, secret: string): Promise<number> {
    const handleUpdate = vi.fn(async () => ({ handled: true }))
    const req = Object.assign(
      (await import("node:stream")).Readable.from([JSON.stringify({ callback_query: { id: "1", data: "x" } })]),
      { method: "POST", url: "/inbound/later", headers: { "x-telegram-bot-api-secret-token": secret } },
    )
    const res = { writeHead: () => res, end: () => res, setHeader: () => res }
    await handleProviderInbound(req as never, res as never, "later", {
      endpointStore,
      permissionCallbacks: { alias: "later", handleUpdate },
      isPublicRequest: () => true,
      checkSessionsToken: () => "ok",
      rejectUnauthorizedSession: () => {},
    } as never)
    return handleUpdate.mock.calls.length
  }

  it("ignores an entry set before its bot started answering approvals, until the owner gives it a new secret", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const entries = store()
    const definition = { slug: "later", provider: "telegram" as const, alias: "later", mode: "route-or-spawn" as const }
    entries.upsert({ ...definition, secret: "theirs" })
    await writeFile(join(home, "config.json"), JSON.stringify({ approvals: { humanTelegramIds: ["42"], permissionTelegramAlias: "later" } }))

    expect(await press(entries, "theirs")).toBe(0)
    expect(warn.mock.calls.flat().join(" ")).toContain("approvals secure-webhook")
    expect(() => asOwner(() => entries.upsert({ ...definition, secret: "theirs" }))).toThrow("new secret")
    asOwner(() => entries.upsert({ ...definition, secret: "fresh" }))
    expect(await press(entries, "fresh")).toBe(1)
    // The delivery's own bookkeeping, without any proof, keeps the mark.
    entries.upsert({ ...entries.get("later")!, lastSeenTs: 5 })
    expect(entries.get("later")!.ownerProof).toBe(true)
    entries.flushSync()
    expect(store().get("later")!.ownerProof).toBe(true)
  })
})
