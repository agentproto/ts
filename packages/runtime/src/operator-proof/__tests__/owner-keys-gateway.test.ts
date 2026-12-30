/**
 * The token of a bot the approval settings rely on is stored with the operator's
 * proof. A new bot alias is still registered without it, and so is everything on
 * a machine that has declared no owner yet. The settings themselves are changed
 * by no daemon call.
 */
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { createServer, type AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { createGateway, type GatewayHandle } from "../../index.js"
import { ensureOperatorCredentialFile, operatorCredentialHeaders } from "../client.js"
import { resetAnonymousOperatorPolicy } from "../policy.js"
import type { CallerProof } from "../caller.js"
import { runWithProof } from "../context.js"
import { CONFIG_KEYS } from "../../config/config-schema.js"
import { makeTelegramBotCredsStore } from "../../messaging/telegram-bot-creds.js"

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
const dirs: string[] = []
const clients: Client[] = []

async function boot(config: Record<string, unknown> = OWNED): Promise<void> {
  await writeFile(join(home, "config.json"), JSON.stringify(config))
  resetAnonymousOperatorPolicy()
  gw = await createGateway({ workspace: home, specs: [], port: await freePort(), boot: false, persist: false })
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "owner-keys-"))
  dirs.push(home)
  prev = process.env.AGENTPROTO_HOME
  process.env.AGENTPROTO_HOME = home
  ensureOperatorCredentialFile()
  await boot()
})
afterEach(async () => {
  for (const c of clients.splice(0)) await c.close().catch(() => {})
  await gw.stop().catch(() => {})
  if (prev === undefined) delete process.env.AGENTPROTO_HOME
  else process.env.AGENTPROTO_HOME = prev
  resetAnonymousOperatorPolicy()
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true })
})

async function call(signed: boolean, name: string, args: Record<string, unknown>): Promise<string> {
  const client = new Client({ name: "owner-keys", version: "0" })
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${gw.url}/mcp?deferred=0`), {
      fetch: (input, init) => {
        const headers = new Headers(init?.headers)
        if (signed) {
          const proof = operatorCredentialHeaders({ url: String(input), method: init?.method ?? "GET", body: init?.body as string | undefined, env: {} })
          for (const [k, v] of Object.entries(proof)) headers.set(k, v)
        }
        return fetch(input, { ...init, headers })
      },
    }),
  )
  clients.push(client)
  const r = (await client.callTool({ name, arguments: args })) as { content: Array<{ text?: string }> }
  return r.content.map(c => c.text ?? "").join("")
}

const config = async (): Promise<string> => readFile(join(home, "config.json"), "utf8")
const stored = async (alias: string): Promise<string | undefined> =>
  readFile(join(home, "telegram-bot-creds", `${alias}.json`), "utf8").catch(() => undefined)
const setToken = (signed: boolean, alias: string, token: string) => call(signed, "telegram_bot_token_set", { alias, token })

describe("the settings that say who may approve", () => {
  it.each([
    ["approvals.humanTelegramIds", ["7"]],
    ["approvals.linkAnswerBots", ["mine"]],
    ["approvals.permissionTelegramAlias", "mine"],
    ["approvals", {}],
  ])("%s is changed by no daemon call", async (key, value) => {
    const before = await config()
    for (const signed of [false, true]) expect(await call(signed, "config_set", { key, value })).toContain("config_set failed")
    const res = await fetch(`${gw.url}/config`, {
      method: "PATCH",
      headers: { "content-type": "application/json", authorization: `Bearer ${gw.token}` },
      body: JSON.stringify({ key, value }),
    })
    expect(res.ok).toBe(false)
    expect(await config()).toBe(before)
  })
  it("knows each of them as a key that is read, never written", () => {
    for (const path of ["approvals.humanTelegramIds", "approvals.linkAnswerBots", "approvals.permissionTelegramAlias"]) {
      expect(CONFIG_KEYS.find(k => k.path === path), path).toMatchObject({ writable: false })
    }
  })
})

describe("the token of a bot the settings trust", () => {
  it("follows approvals.permissionTelegramAlias, and leaves the other aliases alone", async () => {
    await gw.stop()
    await boot({ approvals: { humanTelegramIds: ["42"], permissionTelegramAlias: "mine" } })
    expect(await setToken(false, "mine", "1:forged")).toContain("operator proof")
    expect(await stored("mine")).toBeUndefined()
    await setToken(false, "default", "1:other")
    expect(await stored("default")).toContain("1:other")
  })

  it.each(["default", "second", "Second"])("is not written without proof (%s), first registration included", async alias => {
    expect(await setToken(false, alias, "1:forged")).toContain("operator proof")
    expect(await stored(alias)).toBeUndefined()
  })

  it("is replaced with proof only", async () => {
    await setToken(true, "second", "1:owner")
    await setToken(false, "second", "1:forged")
    expect(await stored("second")).toContain("1:owner")
    await setToken(true, "second", "1:rotated")
    expect(await stored("second")).toContain("1:rotated")
  })

  it.each(["../telegram-bot-creds/second", "x/../second", "../config"])("is not reached through a path (%s)", async alias => {
    await setToken(true, "second", "1:owner")
    const before = await config()
    await setToken(false, alias, "1:forged")
    expect(await stored("second")).toContain("1:owner")
    expect(await config()).toBe(before)
  })
})

describe("the proof that counts", () => {
  const write = (kind: "operator" | "paired", store = makeTelegramBotCredsStore(), alias = "second") =>
    runWithProof({ current: () => ({ kind }) as CallerProof }, () => store.write(alias, { token: "1:x" }))

  it("is the operator's: a paired device's call is refused", async () => {
    await expect(write("paired")).rejects.toThrow(/operator proof/)
    await expect(write("operator")).resolves.toBeUndefined()
  })

  it("follows the settings of the folder the store writes to", async () => {
    const other = await mkdtemp(join(tmpdir(), "owner-keys-other-"))
    dirs.push(other)
    await expect(makeTelegramBotCredsStore(other).write("second", { token: "1:x" })).resolves.toBeUndefined()
    await writeFile(join(other, "config.json"), JSON.stringify({ approvals: { humanTelegramIds: ["42"] } }))
    await expect(makeTelegramBotCredsStore(other).write("default", { token: "1:x" })).rejects.toThrow(/operator proof/)
  })
})

describe("a normal installation", () => {
  it("registers a bot under a new alias without proof", async () => {
    await setToken(false, "my-app-bot", "1:new")
    expect(await stored("my-app-bot")).toContain("1:new")
  })

  it("with no owner declared yet, registers and replaces the default bot without proof", async () => {
    await gw.stop()
    await boot({})
    await setToken(false, "default", "1:first")
    await setToken(false, "default", "1:second")
    expect(await stored("default")).toContain("1:second")
  })
})
