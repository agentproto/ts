/**
 * A gateway that keeps nothing must not even BUILD the permission bridge that posts a card: building it is what starts
 * the channel, so a gateway whose approvals die with it would still send a card a person can answer from a chat, for a
 * request that no longer exists anywhere.
 *
 * Measured from the outside, like its sibling `ephemeral-gateway-isolation.test.ts`: no bot token is stored, the bot API
 * is stubbed, so a card that is sent is counted here and would have been a real message otherwise. The card package is
 * mocked only to observe the bridge being created with the settings a real install has, and to hand the gateway one
 * parked permission to announce.
 *
 * It runs in CI: the gateway needs a built `@agentproto/apps` (`./panel.generated.ts` is generated, never committed).
 */

import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { createServer as createHttpServer } from "node:http"
import { createServer, type AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const created = vi.hoisted(() => ({ bridges: [] as unknown[], started: 0 }))

vi.mock("@agentproto/reach-telegram", async original => {
  const real = (await original()) as Record<string, unknown> & {
    createPermissionTelegramBridge: (o: Record<string, unknown>) => unknown
  }
  return {
    ...real,
    // A fake stored token: a card that is sent lands in the stub below and is counted, instead of failing on credentials.
    createPermissionTelegramBridge: (options: Record<string, unknown>) => {
      created.bridges.push(options)
      const bridge = real.createPermissionTelegramBridge({ ...options, telegramCreds: { read: async () => ({ token: "fake-token" }) } })
      // Starting the bridge is what makes a card possible at all, so the control case measures that, not a message.
      const start = (bridge as { start: () => void }).start.bind(bridge)
      ;(bridge as { start: () => void }).start = () => {
        created.started++
        start()
      }
      return bridge
    },
  }
})

import { createGateway, type GatewayHandle } from "../index.js"
import { DEFAULT_BRIDGED_TOOLS } from "@agentproto/reach-telegram"

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const srv = createServer()
    srv.once("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address() as AddressInfo
      srv.close(() => resolve(port))
    })
  })

let home: string
let workspace: string
let prevHome: string | undefined
let gateway: GatewayHandle | undefined
let hook: ReturnType<typeof createHttpServer> | undefined
const sent: string[] = []
/** The fetch this process really has, put back after each case. */
const realFetch = globalThis.fetch
const webhooks: string[] = []
const dirs: string[] = []

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "ephemeral-permissions-home-"))
  workspace = await mkdtemp(join(tmpdir(), "ephemeral-permissions-ws-"))
  dirs.push(home, workspace)
  prevHome = process.env.AGENTPROTO_HOME
  process.env.AGENTPROTO_HOME = home
  // A real install's settings: cards on, one chat, one human. Nothing here decides whether a gateway may send.
  await writeFile(
    join(home, "config.json"),
    JSON.stringify({
      approvals: { telegramApprovalCards: true, permissionTelegramChatId: "100", permissionTelegramUserIds: ["42"], humanTelegramIds: ["42"] },
      reach: {
        routes: {
          owner: [{ id: "w", kind: "webhook", url: "http://127.0.0.1:1/hook", secret: `whsec_${Buffer.from("x".repeat(32)).toString("base64")}` }],
        },
      },
    }),
  )
  hook = createHttpServer((req, res) => {
    webhooks.push(req.url ?? "")
    req.resume()
    res.end("{}")
  })
  await new Promise<void>(done => hook!.listen(0, "127.0.0.1", done))
  globalThis.fetch = (async (url: unknown, init?: unknown) => {
    if (String(url).includes("api.telegram.org")) {
      sent.push(String(url).split("/").pop() ?? "")
      return new Response('{"ok":true,"result":{"message_id":1}}')
    }
    return realFetch(url as never, init as never)
  }) as typeof fetch
})

afterEach(async () => {
  await gateway?.stop().catch(() => {})
  gateway = undefined
  await new Promise<void>(done => (hook ? hook.close(() => done()) : done()))
  hook = undefined
  globalThis.fetch = realFetch
  if (prevHome === undefined) delete process.env.AGENTPROTO_HOME
  else process.env.AGENTPROTO_HOME = prevHome
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
  created.bridges.length = 0
  created.started = 0
  sent.length = 0
  webhooks.length = 0
  vi.restoreAllMocks()
})

async function boot(persist: boolean): Promise<GatewayHandle> {
  gateway = await createGateway({ workspace, specs: [], port: await freePort(), boot: false, persist })
  return gateway
}

/** One parked permission, as a harness reports it: the bridge is the only thing that would turn it into a card. */
function park(): void {
  const options = created.bridges[0] as { events?: { emit(event: unknown): void } } | undefined
  options?.events?.emit({
    type: "session:permission-request",
    sessionId: "sess_parked",
    permissionId: "perm_1",
    toolName: DEFAULT_BRIDGED_TOOLS[0],
    ts: new Date().toISOString(),
  })
}

describe("a gateway that keeps nothing, with the card settings a real install has", () => {
  it("builds no permission bridge, starts none, and sends no card", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {})
    await boot(false)
    park()
    await new Promise(resolve => setTimeout(resolve, 300))
    expect(created.bridges).toHaveLength(0)
    expect(created.started).toBe(0)
    expect(sent).toEqual([])
  }, 60_000)

  it("sends nothing to a reach webhook either", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {})
    await boot(false)
    park()
    await new Promise(resolve => setTimeout(resolve, 300))
    expect(webhooks).toEqual([])
  }, 60_000)

  it("builds and starts the bridge when its approvals are on disk", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {})
    await boot(true)
    park()
    // The control: the same event, the same settings, an approvals engine that survives. What differs is that the bridge
    // exists and runs, which is the only way a card could ever be posted. No message is asserted: this gateway holds no such
    // permission, so an event alone announces nothing.
    await vi.waitFor(() => expect(created.bridges.length).toBe(1), { timeout: 5_000 })
    await vi.waitFor(() => expect(created.started).toBe(1), { timeout: 5_000 })
  }, 60_000)
})
