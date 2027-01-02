/**
 * A gateway that keeps nothing sends nothing outside itself, and keeps nothing
 * of what it opens. Both are asserted from the outside, on a real gateway: the
 * Telegram card channel is configured, no bot token is stored, so a bridge that
 * runs fails loudly instead of posting — which is exactly what is counted.
 *
 * The end-to-end version needs a built `@agentproto/apps` (`./panel.generated.ts`
 * is generated, never committed), so it runs in CI.
 */

import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { existsSync } from "node:fs"
import { createServer as createHttpServer } from "node:http"
import { createServer, type AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"

import { createGateway, type GatewayHandle } from "../index.js"

/** A stored bot token, so a message that is sent here lands in the stub and is counted instead of failing on credentials. */
vi.mock("../messaging/telegram-bot-creds.js", async original => ({
  ...((await original()) as Record<string, unknown>),
  makeTelegramBotCredsStore: () => ({ read: async () => ({ token: "fake:token" }), write: async () => {}, exists: async () => true }),
}))

/** Every session event bus the gateway creates, so a turn can end on the one this gateway is listening to. */
const buses = vi.hoisted(() => ({ all: [] as Array<{ emit(event: unknown): void }> }))
vi.mock("../sessions/event-bus.js", async original => {
  const real = (await original()) as Record<string, unknown> & { createSessionEventBus: () => { emit(event: unknown): void } }
  return {
    ...real,
    createSessionEventBus: () => {
      const bus = real.createSessionEventBus()
      buses.all.push(bus)
      return bus
    },
  }
})

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const srv = createServer()
    srv.once("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as AddressInfo).port
      srv.close(() => resolve(port))
    })
  })

let home: string
let workspace: string
let prevHome: string | undefined
let gateway: GatewayHandle | undefined
const dirs: string[] = []

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "ephemeral-cards-home-"))
  workspace = await mkdtemp(join(tmpdir(), "ephemeral-cards-ws-"))
  dirs.push(home, workspace)
  prevHome = process.env.AGENTPROTO_HOME
  process.env.AGENTPROTO_HOME = home
  await writeFile(
    join(home, "config.json"),
    JSON.stringify({
      approvals: {
        telegramApprovalCards: true,
        permissionTelegramChatId: "100",
        permissionTelegramUserIds: ["42"],
        humanTelegramIds: ["42"],
      },
    }),
  )
})

afterEach(async () => {
  await gateway?.stop().catch(() => {})
  gateway = undefined
  if (prevHome === undefined) delete process.env.AGENTPROTO_HOME
  else process.env.AGENTPROTO_HOME = prevHome
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
  vi.restoreAllMocks()
})

async function boot(persist: boolean): Promise<GatewayHandle> {
  gateway = await createGateway({ workspace, specs: [], port: await freePort(), boot: false, persist })
  return gateway
}

/** Open one free approval through the daemon's own HTTP surface. */
async function openApproval(gw: GatewayHandle): Promise<string> {
  const res = await fetch(`${gw.url}/approvals`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${gw.token}` },
    body: JSON.stringify({ kind: "send", title: "Send the notice", payload: { body: "a short one" } }),
  })
  expect([200, 201]).toContain(res.status)
  return ((await res.json()) as { id: string }).id
}

const bridgeWarnings = (warn: { mock: { calls: unknown[][] } }): string[] =>
  warn.mock.calls.flat().map(String).filter(line => line.includes("approval-telegram-bridge"))

describe("a gateway that keeps nothing", () => {
  it("posts no card and leaves no approval behind", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const id = await openApproval(await boot(false))
    await new Promise(resolve => setTimeout(resolve, 150))
    expect(id).toMatch(/^apr_/)
    expect(bridgeWarnings(warn)).toEqual([])
    expect(existsSync(join(home, "approvals", id))).toBe(false)
  }, 60_000)

  it("does reach the card bridge when its approvals are on disk", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const id = await openApproval(await boot(true))
    await vi.waitFor(() => expect(bridgeWarnings(warn).length).toBeGreaterThan(0), { timeout: 5_000 })
    await vi.waitFor(() => expect(existsSync(join(home, "approvals", id, "request.json"))).toBe(true))
  }, 60_000)
})

/**
 * The other ways out of a gateway, besides the cards: the end-of-turn advice (`notify.json`, `AGENTPROTO_NOTIFY_URL`) and a
 * `device_offer` delivered to Telegram. Both read the operator's own settings, so both have to be gated by whether this
 * gateway keeps its own state — not by whether the settings exist.
 */
describe("the advice and the offer", () => {
  const telegram: string[] = []
  const advice: string[] = []
  let hook: ReturnType<typeof createHttpServer> | undefined
  const realFetch = globalThis.fetch

  beforeEach(async () => {
    telegram.length = 0
    advice.length = 0
    hook = createHttpServer((req, res) => {
      advice.push(req.url ?? "")
      req.resume()
      res.end("{}")
    })
    await new Promise<void>(done => hook!.listen(0, "127.0.0.1", done))
    const { port } = hook.address() as AddressInfo
    await writeFile(join(home, "notify.json"), JSON.stringify({ url: `http://127.0.0.1:${port}/advice` }))
    globalThis.fetch = (async (url: unknown, init?: unknown) => {
      if (String(url).includes("api.telegram.org")) {
        telegram.push(String(url).split("/").pop() ?? "")
        return new Response('{"ok":true,"result":{"message_id":1}}')
      }
      return realFetch(url as never, init as never)
    }) as typeof fetch
  })

  afterEach(async () => {
    await new Promise<void>(done => (hook ? hook.close(() => done()) : done()))
    hook = undefined
    globalThis.fetch = realFetch
    buses.all.length = 0
  })

  it("sends no advice and no offer from a gateway that keeps nothing", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {})
    // Only the bus this gateway creates: a bus left over from an earlier case would post from ITS gateway, not this one.
    const before = buses.all.length
    const gw = await boot(false)
    for (const bus of buses.all.slice(before)) bus.emit({ type: "session:turn-end", sessionId: "sess_x", awaitingInput: false, ts: new Date().toISOString() })
    // The other way out, asked for explicitly: an offer delivered to Telegram. The bot token is stored (mocked above), so a
    // message here would really have been sent.
    const client = new Client({ name: "throwaway", version: "0" })
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${gw.url}/mcp`), { requestInit: { headers: { authorization: `Bearer ${gw.token}` } } }),
    )
    await client.callTool({ name: "device_offer", arguments: { apps: "*", baseUrl: "https://demo.example", deliver: "telegram" } }).catch(() => undefined)
    await client.close()
    await new Promise(resolve => setTimeout(resolve, 400))
    expect(telegram).toEqual([])
    expect(advice).toEqual([])
  }, 60_000)

  it("does reach the advice on a gateway whose state survives", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {})
    const before = buses.all.length
    await boot(true)
    for (const bus of buses.all.slice(before)) bus.emit({ type: "session:turn-end", sessionId: "sess_x", awaitingInput: false, ts: new Date().toISOString() })
    await vi.waitFor(() => expect(advice.length).toBeGreaterThan(0), { timeout: 5_000 })
  }, 60_000)
})
