/**
 * AIP-53: one proof, one use, over the real HTTP surface. The door (with or without a button value), the launcher and `link-auth` share
 * one record of the proofs used. A proof here passes both checks, as Telegram's do: its Ed25519 signature and its bot token hash.
 */

import { createHmac, sign } from "node:crypto"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { chmod, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createMcpServer } from "@agentproto/mcp-server"

import { startHttpServer, type RuntimeHttpServerOptions } from "../http/http-server.js"
import { createRuntimeEvents } from "../events.js"
import { createSessionsRegistry } from "../sessions/sessions.js"
import type { PtyFactory, PtyProcess } from "../sessions/sessions.js"
import { createAppRegistry } from "../apps/registry.js"
import { mintAppLinkToken, resetAppLinkSigningKeyCacheForTests } from "../apps/link-token.js"
import { mintButtonValue } from "../apps/owner-opening/button-value.js"
import { DurableProofBindings } from "../apps/owner-opening/proof-bindings.js"
import { ProofBindings } from "../apps/owner-opening/stores.js"
import { proofIdentity } from "../messaging/telegram-init-data-ed25519.js"
import { readOwnerOpeningSetting, type OwnerOpeningSetting } from "../apps/owner-opening/settings.js"
import type { ConversationStore } from "../conversations/conversations.js"
import type { HeartbeatRunner } from "../automation/heartbeat.js"
import type { TelegramBotCredsStore } from "../messaging/telegram-bot-creds.js"
import { FAKE_BOT_TOKEN } from "./helpers/telegram-init-data-fixture.js"
import { newTestTelegramKeys, proofFields } from "./helpers/telegram-ed25519-fixture.js"

/** Runs when a file is opened: the durable proof store opens its file between the door's clock reading and its own. */
const opened = vi.hoisted(() => ({ hook: undefined as ((path: string) => void) | undefined }))
vi.mock("node:fs", async original => {
  const actual = await original<typeof import("node:fs")>()
  const openSync = ((...args: Parameters<typeof actual.openSync>) => {
    opened.hook?.(String(args[0]))
    return actual.openSync(...args)
  }) as typeof actual.openSync
  return { ...actual, openSync, default: { ...actual, openSync } }
})

const BOT = FAKE_BOT_TOKEN.split(":")[0]!
const SC = "@agentproto/session-chat"
const OLD_SC = "@agentik/session-chat"
const OTHER = "@acme/gouts"
const LAUNCHER_ORIGIN = "https://launcher.example.test"
const FORWARDED = { "x-forwarded-for": "203.0.113.7" }
const keys = newTestTelegramKeys()
const enc = encodeURIComponent

let seq = 0
/** A proof both checks accept. `dup` adds a second `query_id`, signed like the rest. */
function proof(over: Record<string, string> = {}, dup?: string): string {
  const fields: Array<[string, string]> = Object.entries({ ...proofFields({ userId: 42 }), query_id: `pu${++seq}`, ...over })
  if (dup !== undefined) fields.push(["query_id", dup])
  const lines = (list: Array<[string, string]>) => [...list].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, v]) => `${k}=${v}`).join("\n")
  const signature = sign(null, Buffer.from(`${BOT}:WebAppData\n${lines(fields)}`, "utf8"), keys.privateKey).toString("base64url")
  const signed: Array<[string, string]> = [...fields, ["signature", signature]]
  const secret = createHmac("sha256", "WebAppData").update(FAKE_BOT_TOKEN).digest()
  return new URLSearchParams([...signed, ["hash", createHmac("sha256", secret).update(lines(signed)).digest("hex")]]).toString()
}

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
const noopConversations = (): ConversationStore => ({ async open() {}, async appendTurn() {}, async read() { return { meta: {} as never, turns: [] } }, async list() { return [] }, pathFor: (id: string) => id }) as never
const noopHeartbeat = (): HeartbeatRunner => ({ start() {}, stop() {}, async fireNow() {} })
async function mcpServerFactory() { return (await createMcpServer({ specs: [], name: "main", version: "0" })).server }
const fakePtyFactory = (): PtyFactory => (): PtyProcess => ({ pid: 1, write: () => {}, resize: () => {}, kill: () => {}, onData: () => {}, onExit: () => {} })
const creds: TelegramBotCredsStore = { read: async () => ({ token: FAKE_BOT_TOKEN, updatedAt: "2026-01-01T00:00:00.000Z" }) as never, write: async () => {}, exists: async () => true }

describe("AIP-53: one proof, one use", () => {
  let dir = ""
  let base = ""
  let stop: () => Promise<void>
  let on = true
  let invalid = false
  /** The owner opening's clock when set; the real one otherwise. */
  let clock: number | undefined
  const links = new Map<string, string>()
  let store = ""
  const launcherSecret = Buffer.alloc(32, 7).toString("base64url")
  const savedHome = process.env.AGENTPROTO_HOME

  async function start(): Promise<void> {
    const registry = createAppRegistry()
    const ui = { path: join(dir, "ui.html"), tools: ["session_list"] }
    for (const appId of [SC, OTHER]) registry.upsertApp({ appId, dir, agents: [], workflows: [], unvalidatedAgentTools: [], ui } as never)
    const sessions = createSessionsRegistry({ persist: false, spawnPty: fakePtyFactory() })
    const port = await freePort()
    const credentialFile = join(dir, "launcher.key")
    const setting = async (): Promise<OwnerOpeningSetting> =>
      invalid ? { state: "invalid", reason: "test" } : readOwnerOpeningSetting({ ownerOpening: { enabled: on, telegramIds: ["42"], telegramBotIds: [BOT], launcher: { appId: OTHER, origin: LAUNCHER_ORIGIN, credentialFile, allowedApps: [SC] } } })
    const opts: RuntimeHttpServerOptions = {
      port,
      auth: { mode: "bearer", token: "tunnel-bearer-secret" },
      mcpServerFactory,
      conversations: noopConversations(),
      events: createRuntimeEvents(),
      heartbeat: noopHeartbeat(),
      meta: { workspace: process.cwd(), registered: [] },
      sessions,
      resolveAgentAdapter: (async () => { throw new Error("not used") }) as never,
      ptyEnabled: true,
      appRegistry: registry,
      appLinkKeyPath: join(dir, "app_link_hmac"),
      telegramCreds: creds,
      ownerOpening: {
        readSetting: setting,
        now: () => clock ?? Date.now(),
        telegramPublicKey: keys.publicKey,
        audit: () => {},
        proofBindingsPath: store,
        buttonKeyPath: join(dir, "button-key"),
        postLimits: { perClient: 1000, refusedOverall: 1000 },
      },
    }
    const http = await startHttpServer(opts)
    base = `http://127.0.0.1:${port}`
    stop = async () => {
      await http.stop()
      sessions.shutdown()
    }
  }

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "agentproto-proof-use-"))
    process.env.AGENTPROTO_HOME = dir
    await writeFile(join(dir, "ui.html"), "<!doctype html><html><body></body></html>")
    await writeFile(join(dir, "launcher.key"), launcherSecret)
    await chmod(join(dir, "launcher.key"), 0o600)
    on = true
    invalid = false
    clock = undefined
    opened.hook = undefined
    links.clear()
    store = join(dir, "bindings", "proofs.sqlite")
    await start()
  })
  afterEach(async () => {
    await stop()
    if (savedHome === undefined) delete process.env.AGENTPROTO_HOME
    else process.env.AGENTPROTO_HOME = savedHome
    await rm(dir, { recursive: true, force: true })
    resetAppLinkSigningKeyCacheForTests()
  })

  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(`${base}${path}`, { method: "POST", headers: { ...FORWARDED, origin: base, "content-type": "application/json", ...headers }, body: JSON.stringify(body) })
  const door = async (initData: string, app = SC, button = false): Promise<number> => {
    const value = button ? mintButtonValue({ app, account: "42", bot: BOT, exp: Math.floor(Date.now() / 1000) + 600, epoch: 0 }, join(dir, "button-key")) : undefined
    return (await post(`/apps/${enc(app)}/open/telegram/exchange`, { initData, ...(value === undefined ? {} : { button: value }) })).status
  }
  const mint = (app: string, claims: Record<string, string> = {}): string =>
    mintAppLinkToken({ appId: app, claims: { telegramUserId: "42", ...claims }, ttlMs: 60_000, pendingTelegramAuth: true, keyPath: join(dir, "app_link_hmac") }).token
  const open = async (token: string, initData: string, route: string): Promise<number> => (await post(`/apps/${enc(route)}/link-auth`, { linkToken: token, initData })).status
  /** One link per app, kept: asking again sends the same link. */
  const link = (initData: string, app = SC, route = app): Promise<number> => {
    const token = links.get(app) ?? mint(app)
    links.set(app, token)
    return open(token, initData, route)
  }
  const launcher = async (initData: string): Promise<number> =>
    (await fetch(`${base}/owner-launcher/exchange`, { method: "POST", headers: { origin: LAUNCHER_ORIGIN, authorization: `Launcher ${launcherSecret}`, "content-type": "application/json" }, body: JSON.stringify({ proof: initData }) })).status

  const uses: Record<string, (initData: string) => Promise<number>> = {
    "the door": initData => door(initData),
    "the door with a value": initData => door(initData, SC, true),
    "the launcher": launcher,
    "link-auth": initData => link(initData),
  }
  const pairs = Object.keys(uses).flatMap(first => Object.keys(uses).filter(then => then !== first).map(then => [first, then] as const))

  it.each(pairs)("a proof used by %s is refused by %s", async (first, then) => {
    const initData = proof()
    expect(await uses[first]!(initData)).toBe(200)
    expect(await uses[then]!(initData)).not.toBe(200)
  })

  it("lets the same use come again, except the launcher's", async () => {
    for (const [name, use] of Object.entries(uses)) {
      const initData = proof()
      expect(await use(initData), name).toBe(200)
      expect(await use(initData) === 200, name).toBe(name !== "the launcher")
    }
  })

  it("keeps a link-auth use to its one link: the same link passes, another of the same app is refused", async () => {
    const initData = proof()
    const token = mint(SC)
    expect(await open(token, initData, SC)).toBe(200)
    expect(await open(token, initData, SC)).toBe(200)
    expect(await open(mint(SC, { sessionId: "s2" }), initData, SC)).toBe(403)
    expect(await link(initData, OTHER)).toBe(403)
    expect(await door(initData)).toBe(403)
  })

  it("takes both names of a renamed app for one link and for the door", async () => {
    const first = proof()
    expect(await link(first, OLD_SC)).toBe(200)
    expect(await link(first, OLD_SC, SC)).toBe(200)
    const second = proof()
    expect(await door(second, OLD_SC)).toBe(200)
    expect(await door(second, SC)).toBe(200)
    expect(await link(second, SC)).toBe(403)
  })

  it("refuses a link sent to another app's route before its proof is recorded", async () => {
    const initData = proof()
    expect(await link(initData, SC, OTHER)).toBe(401)
    await expect(stat(store)).rejects.toThrow()
    expect(await door(initData, OTHER)).toBe(200)
  })

  it("records the use while the setting is invalid, and links keep opening", async () => {
    invalid = true
    const initData = proof()
    expect(await link(initData, SC)).toBe(200)
    expect(await link(initData, OTHER)).toBe(403)
    invalid = false
    expect(await door(initData)).toBe(403)
  })

  it("never records an expired proof again at link-auth", async () => {
    const initData = proof()
    const { expiresAtMs } = proofIdentity(initData, BOT)!
    expect(await link(initData)).toBe(200)
    clock = expiresAtMs - 1
    expect(await link(initData)).toBe(200)
    clock = expiresAtMs
    expect(await link(initData)).toBe(403)
    expect(await link(initData, OTHER)).toBe(403)
  })

  it("never takes an expired proof again at the door", async () => {
    const initData = proof()
    const { expiresAtMs } = proofIdentity(initData, BOT)!
    expect(await door(initData)).toBe(200)
    clock = expiresAtMs - 1
    expect(await door(initData)).toBe(200)
    clock = expiresAtMs
    expect(await door(initData)).toBe(401)
    expect(await door(initData, OTHER)).toBe(401)
  })

  it("reads the clock again once the record is held", () => {
    const late = new DurableProofBindings(store, 10, () => 1000)
    expect(late.bind("h", "a", 1000, 999)).toBe("expired")
    expect(new DurableProofBindings(store, 10, () => 999).bind("h", "a", 1000, 999)).toBe("bound")
  })

  it("judges expiry again, on the opening's clock, once the store is reached", async () => {
    const initData = proof()
    const { expiresAtMs } = proofIdentity(initData, BOT)!
    opened.hook = path => {
      if (path === store) clock = expiresAtMs
    }
    expect(await door(initData)).not.toBe(200)
  })

  it("answers expired from both stores, and records nothing", async () => {
    for (const bindings of [new ProofBindings(), new DurableProofBindings(store)]) {
      expect(bindings.bind("h", "a", 1000, 999)).toBe("bound")
      expect(bindings.bind("h", "a", 1000, 1000)).toBe("expired")
      expect(bindings.bind("h", "b", 1000, 1001)).toBe("expired")
      expect(bindings.bind("fresh", "a", 1000, 1000)).toBe("expired")
    }
  })

  it("takes two fresh proofs, one by link-auth and one by the door", async () => {
    expect(await link(proof())).toBe(200)
    expect(await door(proof())).toBe(200)
  })

  it("refuses at link-auth a proof with a line break in a field or a parameter named twice, on or off", async () => {
    for (const value of [true, false]) {
      on = value
      expect(await link(proof({ query_id: "a\nb" }))).toBe(401)
      expect(await link(proof({ query_id: "a\rb" }))).toBe(401)
      expect(await link(proof({}, "second"))).toBe(401)
    }
  })

  it("leaves link-auth as it was while the opening is off: nothing is recorded", async () => {
    on = false
    const initData = proof()
    expect(await link(initData, SC)).toBe(200)
    expect(await link(initData, OTHER)).toBe(200)
    await expect(stat(store)).rejects.toThrow()
  })

  it("refuses link-auth when the use cannot be recorded", async () => {
    await mkdir(store, { recursive: true })
    expect(await link(proof())).toBe(503)
  })
})
