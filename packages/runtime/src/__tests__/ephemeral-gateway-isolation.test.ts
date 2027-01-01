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
import { createServer, type AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { createGateway, type GatewayHandle } from "../index.js"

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
