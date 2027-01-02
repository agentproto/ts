/**
 * The file of queued Telegram cards belongs to the daemon that owns the home, not to anything else that reads it.
 *
 * A gateway that keeps nothing (`persist: false`) resolves its approvals to throwaway directories, but it used to take the
 * card store anyway: it read the file a running daemon had written, compared it to its own empty inbox, stripped the buttons
 * of every live card and emptied the file. With a real token that is a card losing its answer for a request that still
 * exists elsewhere.
 */

import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { createServer, type AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, it, vi } from "vitest"

/** A stored bot token: a card that is sent lands in the stub below instead of failing on credentials. */
vi.mock("../messaging/telegram-bot-creds.js", async original => ({
  ...((await original()) as Record<string, unknown>),
  makeTelegramBotCredsStore: () => ({ read: async () => ({ token: "fake:token" }), write: async () => {}, exists: async () => true }),
}))

import { createGateway } from "../index.js"

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const srv = createServer()
    srv.once("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address() as AddressInfo
      srv.close(() => resolve(port))
    })
  })

const realFetch = globalThis.fetch
const dirs: string[] = []
let prevHome: string | undefined

afterEach(async () => {
  globalThis.fetch = realFetch
  if (prevHome === undefined) delete process.env.AGENTPROTO_HOME
  else process.env.AGENTPROTO_HOME = prevHome
  prevHome = undefined
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
  vi.restoreAllMocks()
})

/** One live card, as the daemon that owns this home wrote it: a token, a message number, and its scope. */
const LIVE_CARD = { permissionId: "perm_live", token: "aabbccddeeff", messageId: 7, text: "Approval needed", scope: JSON.stringify(["default", "100", "fake"]) }

async function bootAndLook(persist: boolean): Promise<{ edits: string[]; cards: number }> {
  const home = await mkdtemp(join(tmpdir(), "card-store-home-"))
  const workspace = await mkdtemp(join(tmpdir(), "card-store-ws-"))
  dirs.push(home, workspace)
  prevHome = process.env.AGENTPROTO_HOME
  process.env.AGENTPROTO_HOME = home
  const file = join(home, "permission-telegram-cards.json")
  await writeFile(file, JSON.stringify({ version: 1, cards: [LIVE_CARD] }))
  await writeFile(
    join(home, "config.json"),
    JSON.stringify({ approvals: { permissionTelegramChatId: "100", permissionTelegramUserIds: ["42"] } }),
  )
  const edits: string[] = []
  globalThis.fetch = (async (url: unknown, init?: { body?: string }) => {
    if (String(url).includes("api.telegram.org")) {
      edits.push(`${String(url).split("/").pop()} ${String(init?.body ?? "")}`)
      return new Response('{"ok":true,"result":{"message_id":1}}')
    }
    return realFetch(url as never, init as never)
  }) as typeof fetch
  vi.spyOn(console, "warn").mockImplementation(() => {})

  const gateway = await createGateway({ workspace, specs: [], port: await freePort(), boot: false, persist })
  try {
    await new Promise(resolve => setTimeout(resolve, 400))
    return { edits, cards: (JSON.parse(await readFile(file, "utf8")) as { cards: unknown[] }).cards.length }
  } finally {
    await gateway.stop().catch(() => {})
  }
}

it("a gateway that keeps nothing leaves the owner's live cards alone", async () => {
  const seen = await bootAndLook(false)
  expect(seen).toEqual({ edits: [], cards: 1 })
}, 60_000)

it("the daemon that owns the home closes the card it can see is over", async () => {
  const seen = await bootAndLook(true)
  expect(seen.edits).toHaveLength(1)
  expect(seen.cards).toBe(0)
}, 60_000)
