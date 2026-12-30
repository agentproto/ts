/**
 * The host-owned secret field of an app setup step: a secret prompt is typed
 * in a page the daemon serves, goes to the declared slot, and appears nowhere
 * else. Runs a real daemon HTTP server, the MCP setup tools and the Telegram
 * bot tools on one fixture app.
 *
 * The isolation of the page from the page that frames it is checked on the
 * response headers (CSP `sandbox` without `allow-same-origin`, `frame-ancestors`,
 * COOP/CORP): there is no browser in this suite.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { createMcpServer } from "@agentproto/mcp-server"
import { defineApp, type AppSetupStep } from "@agentproto/app"
import { defineAgent } from "@agentproto/agent"
import { startHttpServer } from "../http/http-server.js"
import { createRuntimeEvents } from "../events.js"
import { createSessionsRegistry } from "../sessions/sessions.js"
import { performInstall, registerAppTools } from "../apps/tools.js"
import { registerAppSetupTools } from "../apps/setup/tools.js"
import { createAppRegistry } from "../apps/registry.js"
import { resetAppDataPlan, setAppDataPlan } from "../apps/data-plan.js"
import { initDataRoot } from "../apps/data-markers.js"
import { HOST_CALLER } from "../permissions/caller-scope.js"
import { makeTelegramBotCredsStore, registerTelegramBotTools } from "../messaging/telegram-bot-creds.js"
import { runAppSetup } from "../apps/setup/engine.js"
import { FIELD_TOKEN_TTL_MS, fieldTokens, makeFieldTokens, makeSecretSlotStore, protectedFieldDeps, submitProtectedField } from "../apps/setup/protected-field.js"
import { fieldFrameAncestors } from "../http/routes/setup-field/route.js"
import { SetupInputError } from "../apps/setup/types.js"
import { PAGE_CSS } from "../apps/setup/protected-field-page.js"
import type { AppSetupStore } from "../apps/setup/ledger.js"
import type { ConversationStore } from "../conversations/conversations.js"
import type { HeartbeatRunner } from "../automation/heartbeat.js"
import type { SetupLedgerRecord } from "@agentproto/provider-kit"

/** A made-up token of the shape a bot father issues. Not a credential. */
const FAKE_SECRET = "123456789:AAEexample_fake_token_value_0123456789"
const SLUG = "example/telegram-bot-token"
const ALIAS = "example-telegram-bot-token"
const APP_ID = "@example/demo-app"
const STEP = "bot-token"

let root: string
let prevHome: string | undefined

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "app-setup-field-"))
  prevHome = process.env["AGENTPROTO_HOME"]
  process.env["AGENTPROTO_HOME"] = join(root, "home")
})
afterEach(async () => {
  resetAppDataPlan()
  vi.restoreAllMocks()
  if (prevHome === undefined) delete process.env["AGENTPROTO_HOME"]
  else process.env["AGENTPROTO_HOME"] = prevHome
  await rm(root, { recursive: true, force: true })
})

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

const noopConversations = (): ConversationStore => ({
  async open() {},
  async appendTurn() {},
  async read() {
    return { meta: {} as never, turns: [] }
  },
  async list() {
    return []
  },
  pathFor: (id: string) => id,
})
const noopHeartbeat = (): HeartbeatRunner => ({ start() {}, stop() {}, async fireNow() {} })

const secretStep = (slug = SLUG): AppSetupStep => ({
  id: STEP,
  kind: "prompt",
  type: "secret",
  title: "Connect the bot",
  description: "The bot sends and receives messages for this app. <b>Keep it private</b>.",
  prompt: "Bot token",
  guide: ["Open a chat with the bot father.", "Send the command that creates a bot.", "Copy the token it replies with."],
  persist: { secret_slug: slug },
})

function json(result: unknown): any {
  const text = (result as { content?: Array<{ type: string; text?: string }> }).content?.find(c => c.type === "text")?.text
  if (!text) throw new Error("no text content")
  return JSON.parse(text)
}

/** Every file under `dir` that holds `needle`. */
async function filesHolding(dir: string, needle: string): Promise<string[]> {
  const out: string[] = []
  for (const name of await readdir(dir)) {
    const full = join(dir, name)
    if ((await stat(full)).isDirectory()) out.push(...(await filesHolding(full, needle)))
    else if ((await readFile(full, "utf8").catch(() => "")).includes(needle)) out.push(full)
  }
  return out
}

async function boot(step: AppSetupStep = secretStep()) {
  const appDir = join(root, "app")
  await defineApp({
    id: APP_ID,
    name: "Demo App",
    agents: [{ agent: defineAgent({ schema: "agent/v1", id: "worker", description: "A worker.", model: "claude-sonnet-5" }), body: "Work." }],
    setup: [step],
  }).emit(appDir)
  initDataRoot(root)
  setAppDataPlan({ dataRoot: root })
  const appRegistry = createAppRegistry()
  const installed = await performInstall(appDir, appRegistry, async () => [], async () => null, {
    skipDaemonChecks: true,
    workspacesConfigPath: join(root, "workspaces.json"),
  })
  expect(installed.ok).toBe(true)

  const telegramCreds = makeTelegramBotCredsStore()
  const mcp = new McpServer({ name: "setup-field-test", version: "0" })
  registerAppTools(mcp, {
    registry: createSessionsRegistry({ persist: false }),
    listRegisteredToolIds: async () => [],
    appRegistry,
    resolveAgentAdapter: async () => null,
    workspacesConfigPath: join(root, "workspaces.json"),
  })
  registerAppSetupTools(mcp, { appRegistry, callerScope: HOST_CALLER })
  registerTelegramBotTools(mcp, { telegramCreds })
  const [ct, st] = InMemoryTransport.createLinkedPair()
  await mcp.connect(st)
  const client = new Client({ name: "setup-field-test-client", version: "0" })
  await client.connect(ct)

  const registry = createSessionsRegistry({ persist: false })
  const port = await freePort()
  const http = await startHttpServer({
    port,
    auth: { mode: "none" },
    mcpServerFactory: async () => (await createMcpServer({ specs: [], name: "main", version: "0" })).server,
    conversations: noopConversations(),
    events: createRuntimeEvents(),
    heartbeat: noopHeartbeat(),
    meta: { workspace: process.cwd(), registered: [] },
    sessions: registry,
    resolveAgentAdapter: (async () => {
      throw new Error("not used in this test")
    }) as never,
    appRegistry,
    appToolCallDeps: { dispatchTool: async () => "ok" },
    telegramCreds,
  } as never)
  const base = `http://127.0.0.1:${port}`
  const pageUrl = `${base}/apps/${encodeURIComponent(APP_ID)}/setup/steps/${STEP}`
  const stop = async (): Promise<void> => {
    await http.stop()
    registry.shutdown()
  }
  return { client, base, pageUrl, stop, telegramCreds }
}

const tokenOf = (html: string): string => /name="token" value="([^"]+)"/.exec(html)![1]!

function submit(url: string, fields: Record<string, string>, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(url, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", origin: "null", ...headers },
    body: new URLSearchParams(fields).toString(),
  })
}

describe("a secret setup step, over a running daemon", () => {
  it("asks for the page instead of failing, and refuses a secret passed as an answer", async () => {
    const { client, stop } = await boot()
    try {
      const status = json(await client.callTool({ name: "app_setup_status", arguments: { appId: APP_ID } }))
      expect(status.errors).toEqual([])
      expect(status.state).toBe("required")
      expect(status.steps[0].needs).toEqual({
        type: "protected",
        prompt: "Bot token",
        url: `/apps/${encodeURIComponent(APP_ID)}/setup/steps/${STEP}`,
      })
      // Refused as bad input, before any step runs.
      const run = (await client.callTool({ name: "app_setup_run", arguments: { appId: APP_ID, answers: { [STEP]: FAKE_SECRET } } })) as { isError?: boolean }
      expect(run.isError).toBe(true)
      expect(JSON.stringify(run)).toContain("is a secret")
      expect(JSON.stringify(run)).not.toContain(FAKE_SECRET)
    } finally {
      await stop()
    }
  })

  it("serves the page with title, description, numbered guide and a masked field, drawn with shell tokens only", async () => {
    const { pageUrl, stop } = await boot()
    try {
      const res = await fetch(pageUrl)
      const html = await res.text()
      expect(res.status).toBe(200)
      expect(res.headers.get("content-type")).toContain("text/html")
      expect(html).toContain("<h1>Connect the bot</h1>")
      // The description is text: markup in it is escaped, never live.
      expect(html).toContain("&lt;b&gt;Keep it private&lt;/b&gt;")
      expect(html).not.toContain("<b>Keep")
      expect(html).toMatch(/<ol><li>Open a chat with the bot father\.<\/li><li>Send the command[^<]*<\/li><li>Copy the token[^<]*<\/li><\/ol>/)
      expect(html).toContain('type="password"')
      expect(html).not.toContain("<script")
      expect(html).not.toMatch(/style="/)
      // No literal colour in what this page adds on top of the shell's own tokens.
      expect(PAGE_CSS).not.toMatch(/#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(|oklch\(|\b(?:white|black|red|green|blue)\b/)
      expect(PAGE_CSS).toContain("var(--")
    } finally {
      await stop()
    }
  })

  it("isolates the page from its frame: opaque origin, known ancestors only, no cache, no referrer (header test, no browser)", async () => {
    const { pageUrl, stop } = await boot()
    try {
      const res = await fetch(pageUrl)
      const csp = res.headers.get("content-security-policy") ?? ""
      // `sandbox` without `allow-same-origin`: the frame has an opaque origin, so no script of the page around it can read it.
      expect(csp).toMatch(/(?:^|; )sandbox allow-forms(?:;|$)/)
      expect(csp).not.toContain("allow-same-origin")
      expect(csp).toContain("script-src 'none'")
      expect(csp).toContain("default-src 'none'")
      expect(csp).toContain("form-action 'self'")
      const ancestors = /frame-ancestors ([^;]+)/.exec(csp)![1]!.split(" ")
      expect(ancestors).toContain("'self'")
      expect(ancestors).toContain("vscode-webview:")
      expect(ancestors).not.toContain("*")
      expect(ancestors.every(a => a === "'self'" || /^[a-z-]+:$/.test(a) || /^https:\/\/(?:web|webk|webz)\.telegram\.org$/.test(a))).toBe(true)
      expect(res.headers.get("cross-origin-opener-policy")).toBe("same-origin")
      expect(res.headers.get("cross-origin-resource-policy")).toBe("same-origin")
      expect(res.headers.get("cache-control")).toBe("no-store")
      expect(res.headers.get("referrer-policy")).toBe("no-referrer")
      expect(res.headers.get("x-content-type-options")).toBe("nosniff")
    } finally {
      await stop()
    }
  })

  it("answers 403 with the command to run when the bot is one the approval settings use", async () => {
    await mkdir(join(root, "home"), { recursive: true })
    await writeFile(join(root, "home", "config.json"), JSON.stringify({ approvals: { humanTelegramIds: ["42"], permissionTelegramAlias: ALIAS } }))
    const { pageUrl, stop, telegramCreds } = await boot()
    try {
      const page = await (await fetch(pageUrl)).text()
      const res = await submit(pageUrl, { token: tokenOf(page), value: FAKE_SECRET })
      const body = await res.text()
      expect(res.status).toBe(403)
      expect(body).toContain("agentproto call telegram_bot_token_set")
      expect(body).toContain(ALIAS)
      expect(body).not.toContain(FAKE_SECRET)
      expect(await telegramCreds.exists(ALIAS)).toBe(false)
    } finally {
      await stop()
    }
  })

  it("stores the value in the declared slot only, and the secret is found nowhere else", async () => {
    const out: string[] = []
    for (const m of ["log", "info", "warn", "error", "debug"] as const) vi.spyOn(console, m).mockImplementation((...a: unknown[]) => void out.push(a.map(String).join(" ")))
    vi.spyOn(process.stdout, "write").mockImplementation(((c: unknown) => (out.push(String(c)), true)) as never)
    vi.spyOn(process.stderr, "write").mockImplementation(((c: unknown) => (out.push(String(c)), true)) as never)

    const { client, pageUrl, stop, telegramCreds } = await boot()
    try {
      const seen: string[] = []
      const page = await (await fetch(pageUrl)).text()
      seen.push(page)
      const res = await submit(pageUrl, { token: tokenOf(page), value: `  ${FAKE_SECRET}\n` })
      const body = await res.text()
      seen.push(body, JSON.stringify([...res.headers.entries()]))
      expect(res.status).toBe(200)
      // The frame around the page is told "done", never the value.
      expect(body).toContain('"type":"agentproto:setup-field"')
      expect(body).toContain('"done":true')
      expect(body).toContain(`"stepId":"${STEP}"`)

      // The declared bot alias answers configured.
      const tg = json(await client.callTool({ name: "telegram_bot_token_status", arguments: { alias: ALIAS } }))
      expect(tg.configured).toBe(true)
      expect((await telegramCreds.read(ALIAS))?.token).toBe(FAKE_SECRET)

      // The registry: done, no value, persistedTo names the slot.
      const status = json(await client.callTool({ name: "app_setup_status", arguments: { appId: APP_ID } }))
      expect(status.state).toBe("ready")
      expect(status.steps[0]).toMatchObject({ id: STEP, status: "done", persistedTo: `secret:${SLUG}` })
      seen.push(JSON.stringify(status))
      for (const name of ["app_list", "app_status", "app_setup_run"]) {
        const args = name === "app_list" ? {} : { appId: APP_ID }
        const r = await client.callTool({ name, arguments: args }).catch((e: unknown) => String(e))
        seen.push(JSON.stringify(r))
      }
      // Every other response, the setup ledger, every file of the home and the logs: the value is not there.
      for (const text of seen) expect(text).not.toContain(FAKE_SECRET)
      expect(out.join("\n")).not.toContain(FAKE_SECRET)
      const holders = await filesHolding(root, FAKE_SECRET)
      expect(holders).toEqual([join(root, "home", "telegram-bot-creds", `${ALIAS}.json`)])
      const mode = (await stat(holders[0]!)).mode & 0o777
      expect(mode).toBe(0o600)
    } finally {
      await stop()
    }
  })

  it("spends the submit token on first use", async () => {
    const { pageUrl, stop, telegramCreds } = await boot()
    try {
      const page = await (await fetch(pageUrl)).text()
      const token = tokenOf(page)
      expect((await submit(pageUrl, { token, value: FAKE_SECRET })).status).toBe(200)
      const other = "987654321:AAEother_fake_token_value_9876543210"
      const again = await submit(pageUrl, { token, value: other })
      expect(again.status).toBe(410)
      expect(await again.text()).toContain('"done":false')
      expect((await telegramCreds.read(ALIAS))?.token).toBe(FAKE_SECRET)
    } finally {
      await stop()
    }
  })

  it("refuses a made-up token and a token of another step", async () => {
    const { pageUrl, stop, telegramCreds } = await boot()
    try {
      expect((await submit(pageUrl, { token: "not-a-token", value: FAKE_SECRET })).status).toBe(410)
      // A real token, minted for another step of the same app, or for the same step of another app.
      expect((await submit(pageUrl, { token: fieldTokens.mint({ appId: APP_ID, stepId: "other-step" }), value: FAKE_SECRET })).status).toBe(410)
      expect((await submit(pageUrl, { token: fieldTokens.mint({ appId: "@example/other-app", stepId: STEP }), value: FAKE_SECRET })).status).toBe(410)
      expect(await telegramCreds.exists(ALIAS)).toBe(false)
    } finally {
      await stop()
    }
  })

  it("refuses an unknown origin, on the page and on the submit, and writes nothing", async () => {
    const { pageUrl, stop, telegramCreds } = await boot()
    try {
      const page = await (await fetch(pageUrl)).text()
      const evil = { origin: "https://evil.example" }
      expect((await fetch(pageUrl, { headers: evil })).status).toBe(403)
      const res = await submit(pageUrl, { token: tokenOf(page), value: FAKE_SECRET }, evil)
      expect(res.status).toBe(403)
      expect(await telegramCreds.exists(ALIAS)).toBe(false)
      // The refused request did not spend the token: the legitimate page still works.
      expect((await submit(pageUrl, { token: tokenOf(page), value: FAKE_SECRET })).status).toBe(200)
    } finally {
      await stop()
    }
  })

  it("accepts a write only as a bounded POST: no GET that writes, no JSON, no oversized body", async () => {
    const { pageUrl, stop, telegramCreds } = await boot()
    try {
      const page = await (await fetch(pageUrl)).text()
      // A GET with the value and token in the query string is just the page again.
      const get = await fetch(`${pageUrl}?token=${tokenOf(page)}&value=${encodeURIComponent(FAKE_SECRET)}`)
      expect(get.status).toBe(200)
      expect(await telegramCreds.exists(ALIAS)).toBe(false)
      for (const method of ["PUT", "DELETE", "PATCH"]) expect((await fetch(pageUrl, { method })).status).toBe(405)
      const asJson = await fetch(pageUrl, {
        method: "POST",
        headers: { "content-type": "application/json", origin: "null" },
        body: JSON.stringify({ token: tokenOf(page), value: FAKE_SECRET }),
      })
      expect(asJson.status).toBe(415)
      const big = await submit(pageUrl, { token: tokenOf(page), value: "x".repeat(10_000) })
      expect(big.status).toBe(413)
      expect(await telegramCreds.exists(ALIAS)).toBe(false)
    } finally {
      await stop()
    }
  })

  it("rejects a value that is not a bot token with a fresh form, and does not echo it", async () => {
    const { pageUrl, stop, telegramCreds } = await boot()
    try {
      const page = await (await fetch(pageUrl)).text()
      const wrong = "not-a-bot-token-at-all"
      const res = await submit(pageUrl, { token: tokenOf(page), value: wrong })
      const body = await res.text()
      expect(res.status).toBe(422)
      expect(body).not.toContain(wrong)
      expect(await telegramCreds.exists(ALIAS)).toBe(false)
      expect((await submit(pageUrl, { token: tokenOf(body), value: FAKE_SECRET })).status).toBe(200)
      expect(await telegramCreds.exists(ALIAS)).toBe(true)
    } finally {
      await stop()
    }
  })

  it("says done only when the engine recorded the step as done", async () => {
    // `skip_if` needs consent the page never gives: the value is stored, the step stays pending.
    const { client, pageUrl, stop, telegramCreds } = await boot({ ...secretStep(), skip_if: { cmd: "false" } } as AppSetupStep)
    try {
      const page = await (await fetch(pageUrl)).text()
      const res = await submit(pageUrl, { token: tokenOf(page), value: FAKE_SECRET })
      const body = await res.text()
      expect(body).toContain('"done":false')
      expect(body).not.toContain('"done":true')
      expect(body).not.toContain(FAKE_SECRET)
      expect(await telegramCreds.exists(ALIAS)).toBe(true)
      const status = json(await client.callTool({ name: "app_setup_status", arguments: { appId: APP_ID } }))
      expect(status.steps[0].status).not.toBe("done")
    } finally {
      await stop()
    }
  })

  it("fails closed on a slot this host cannot store: unsupported step, and no page", async () => {
    const { client, pageUrl, stop } = await boot(secretStep("example/api-key"))
    try {
      const status = json(await client.callTool({ name: "app_setup_status", arguments: { appId: APP_ID } }))
      expect(status.errors[0]).toMatchObject({ code: "setup_unsupported_step", stepId: STEP })
      expect((await fetch(pageUrl)).status).toBe(404)
    } finally {
      await stop()
    }
  })
})

describe("submit tokens", () => {
  const scope = { appId: APP_ID, stepId: STEP }

  it("expire", () => {
    let now = 1_000
    const tokens = makeFieldTokens({ now: () => now })
    const t = tokens.mint(scope)
    now += FIELD_TOKEN_TTL_MS + 1
    expect(tokens.consume(t, scope)).toBe(false)
  })

  it("serve once, and only for their own step", () => {
    const tokens = makeFieldTokens()
    const t = tokens.mint(scope)
    expect(tokens.consume(t, { appId: APP_ID, stepId: "other" })).toBe(false)
    // A wrong-scope attempt spends it too.
    expect(tokens.consume(t, scope)).toBe(false)
    const u = tokens.mint(scope)
    expect(tokens.consume(u, scope)).toBe(true)
    expect(tokens.consume(u, scope)).toBe(false)
  })

  it("a live token still serves just before its expiry", () => {
    let now = 0
    const tokens = makeFieldTokens({ now: () => now })
    const t = tokens.mint(scope)
    now += FIELD_TOKEN_TTL_MS - 1
    expect(tokens.consume(t, scope)).toBe(true)
  })

  it("submitProtectedField trims surrounding whitespace itself, and refuses a blank value", async () => {
    const tokens = makeFieldTokens()
    const written: string[] = []
    const slots = makeSecretSlotStore({ read: async () => null, write: async (_a, c) => void written.push(c.token), exists: async () => false })
    expect(await submitProtectedField({ tokens, slots, scope, slug: SLUG, token: tokens.mint(scope), value: `  ${FAKE_SECRET}\n` })).toEqual({ ok: true, slug: SLUG })
    expect(written).toEqual([FAKE_SECRET])
    expect(await submitProtectedField({ tokens, slots, scope, slug: SLUG, token: tokens.mint(scope), value: " \n " })).toEqual({ ok: false, reason: "invalid_value" })
    expect(written).toEqual([FAKE_SECRET])
  })

  it("submitProtectedField writes nothing on an expired token", async () => {
    let now = 0
    const tokens = makeFieldTokens({ now: () => now })
    const written: string[] = []
    const slots = { ...makeSecretSlotStore({ read: async () => null, write: async (_a, c) => void written.push(c.token), exists: async () => false }) }
    const t = tokens.mint(scope)
    now += FIELD_TOKEN_TTL_MS + 1
    expect(await submitProtectedField({ tokens, slots, scope, slug: SLUG, token: t, value: FAKE_SECRET })).toEqual({ ok: false, reason: "bad_token" })
    expect(written).toEqual([])
  })
})

describe("the setup engine with a protected field", () => {
  const memStore = (): AppSetupStore & { record: SetupLedgerRecord | null } => {
    const s = {
      record: null as SetupLedgerRecord | null,
      read: async () => s.record,
      write: async (r: SetupLedgerRecord) => void (s.record = r),
    }
    return s
  }
  const slots = (stored: boolean) => makeSecretSlotStore({ read: async () => null, write: async () => {}, exists: async () => stored })

  it("without a protected field a secret prompt stays unsupported", async () => {
    const r = await runAppSetup({ appId: APP_ID, steps: [secretStep()], store: memStore() })
    expect(r.errors).toEqual([expect.objectContaining({ code: "setup_unsupported_step", stepId: STEP })])
  })

  it("a secret with env or cmd as its slot is unsupported", async () => {
    const step = { ...secretStep(), persist: { env: "BOT_TOKEN" } } as AppSetupStep
    const r = await runAppSetup({ appId: APP_ID, steps: [step], store: memStore(), deps: { protectedField: protectedFieldDeps(slots(false)) } })
    expect(r.errors[0]).toMatchObject({ code: "setup_unsupported_step" })
  })

  it("refuses a secret in answers up front, even when the step is not run in this pass", async () => {
    const steps = [secretStep(), { id: "name", kind: "prompt", prompt: "Name" } as AppSetupStep]
    const run = runAppSetup({ appId: APP_ID, steps, store: memStore(), input: { only: ["name"], answers: { name: "x", [STEP]: FAKE_SECRET } }, deps: { protectedField: protectedFieldDeps(slots(true)) } })
    await expect(run).rejects.toBeInstanceOf(SetupInputError)
    await expect(run).rejects.not.toThrow(FAKE_SECRET)
  })

  it("converges to done, with no value, when the slot already holds one", async () => {
    const store = memStore()
    const r = await runAppSetup({ appId: APP_ID, steps: [secretStep()], store, deps: { protectedField: protectedFieldDeps(slots(true)) } })
    expect(r.steps[0]).toMatchObject({ status: "done", satisfiedBy: "probe", persistedTo: `secret:${SLUG}` })
    expect(JSON.stringify(store.record)).not.toContain("AAE")
    expect(r.answers).toEqual({})
  })
})

describe("frame ancestors of the field page", () => {
  it("adds the embedders the app declares, and drops anything that is not a plain source", () => {
    const app = { ui: { csp: { frameDomains: ["https://embed.example.com", "https://x.example; script-src *", "vscode-webview:"] } } }
    expect(fieldFrameAncestors(["vscode-webview:"], app)).toEqual(["vscode-webview:", "https://embed.example.com"])
    expect(fieldFrameAncestors(["vscode-webview:"], {})).toEqual(["vscode-webview:"])
  })
})
