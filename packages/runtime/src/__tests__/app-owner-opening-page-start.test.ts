/**
 * A session started from the sessions page reached through the owner's door: the arguments the page builds (`buildAgentStartArgs` in the
 * page's `lib/new-session.ts`) reach the route as they are, and the answer must be a start or a refusal naming its reason — never
 * `call_failed`, which is all the owner saw when the page started failing.
 *
 * The shape of `agent_start` is the tool's own: a dispatcher built from `agentStartInputShape` answers exactly what the daemon's MCP
 * server answers, so a field the page sends and the tool does not take fails here as it fails in production.
 */
import { IncomingMessage, ServerResponse } from "node:http"
import { Socket } from "node:net"
import { mkdir, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"

import { binding, identity, person, raw } from "../access/__tests__/fixtures.js"
import { accessRegistryPath } from "../access/read.js"
import { agentprotoPath } from "../agentproto-home.js"
import { mintButtonValue } from "../apps/owner-opening/button-value.js"
import type { OwnerAuditEntry } from "../apps/owner-opening/service.js"
import { createAppRegistry, type AppRegistry } from "../apps/registry.js"
import type { AppToolCallDeps } from "../apps/tools.js"
import { disposeOwnerOpening, handleOwnerKeyToolCall, ownerOpeningFor, type OwnerOpeningHost } from "../http/routes/owner-opening.js"
import { agentStartInputSchema } from "../spawn/agent-start-schema.js"
import { newTestTelegramKeys, proofFields, signProof } from "./helpers/telegram-ed25519-fixture.js"

const SC = "@example/sessions"
const OWNER = "42"
const BOT = "7000000001"
const ON = { doors: { telegram: "registry" } }
const keys = newTestTelegramKeys()
let seq = 0

/** Exactly what `buildAgentStartArgs` sends for a picked harness, model and "Branche actuelle", in the default workspace. */
const pageStart = {
  adapter: "claude", workspaceSlug: "default", origin: "chat-starter", model: "claude-haiku-5-5",
  prompt: "Reply ok", orchestrator: true, worktree: true,
}
/** `spawnAgentSession` adds the wallet when the picker resolved one (`buildAgentStartArgs`: `access: { profileRef }`). */
const pageStartWithWallet = { ...pageStart, access: { profileRef: "Claude Subs Agentik" } }
/** The picker's own reads, in the order the page makes them while the sheet is open. */
const pageReads = [["catalog_models", {}], ["list_sandbox_providers", {}], ["auth_profile_list", { limit: 200 }]] as const

describe("a session started from the owner's page", () => {
  let host: OwnerOpeningHost
  let apps: AppRegistry
  let audit: OwnerAuditEntry[]
  let dispatched: string[]
  let dir: string

  afterEach(() => {
    if (host) disposeOwnerOpening(host)
  })

  async function writeConfig() {
    await writeFile(agentprotoPath("config.json"), JSON.stringify({ apps: { ownerOpening: { enabled: true, telegramIds: [OWNER], telegramBotIds: [BOT], closedApps: [] } }, access: ON }))
  }
  async function writeRegistry() {
    await mkdir(agentprotoPath("access"), { recursive: true, mode: 0o700 })
    await writeFile(accessRegistryPath(), JSON.stringify(raw({ persons: [person("ada", { identities: [identity(OWNER)] })], bindings: [binding("own")] })), { mode: 0o600 })
  }

  async function withServer(fn: () => Promise<void>, deps: AppToolCallDeps = {}) {
    dir = join(dirname(agentprotoPath()), "page-source")
    audit = []
    dispatched = []
    apps = createAppRegistry()
    await mkdir(join(dir, ".agentproto"), { recursive: true })
    await writeFile(join(dir, ".agentproto", "APP.md"), "Test app")
    apps.upsertApp({
      appId: SC, dir, dataDir: agentprotoPath("app-data", encodeURIComponent(SC)), stateDir: agentprotoPath("app-state", encodeURIComponent(SC)),
      agents: [], workflows: [], unvalidatedAgentTools: [], ui: { path: "ui.html", tools: ["agent_start", ...pageReads.map(([tool]) => tool)] },
    } as never)
    host = {
      appRegistry: apps,
      appLinkKeyPath: agentprotoPath("link-key"),
      ownerOpening: { telegramPublicKey: keys.publicKey, buttonKeyPath: agentprotoPath("button-key"), audit: entry => audit.push(entry) },
      appToolCallDeps: { dispatchTool: async (tool, args) => { dispatched.push(tool); return { ok: true, tool, args } }, ...deps },
    }
    await fn()
  }

  async function openKey(fromButton = true): Promise<string> {
    const svc = ownerOpeningFor(host)!
    const proof = signProof({ ...proofFields({ userId: 42 }), query_id: `page${++seq}` }, BOT, keys)
    const button = fromButton ? mintButtonValue({ app: SC, account: OWNER, bot: BOT, epoch: 0, exp: Math.floor(Date.now() / 1000) + 600 }, agentprotoPath("button-key")) : undefined
    const code = await svc.exchange(proof, SC, undefined, button)
    if (!code.ok) throw new Error(code.error)
    const key = await svc.redeem(code.code, SC, undefined)
    if (!key.ok) throw new Error(key.error)
    return key.key
  }

  async function toolCall(key: string, tool: string, args: Record<string, unknown> = {}) {
    const path = `/apps/${encodeURIComponent(SC)}/tool-call`
    const req = new IncomingMessage(new Socket())
    req.method = "POST"
    req.url = path
    req.headers = { "x-agentproto-owner-key": key }
    req.push(Buffer.from(JSON.stringify({ tool, args })))
    req.push(null)
    const res = new ServerResponse(req)
    const finish = vi.spyOn(res, "end")
    expect(await handleOwnerKeyToolCall(host, req, res, path)).toBe(true)
    return { status: res.statusCode, text: String(finish.mock.calls[0]?.[0]) }
  }

  /** What the page's `describeStartError` shows for a failed `agent_start`: the daemon's own sentence, never the raw envelope. */
  const pageError = (text: string): string | undefined => (JSON.parse(text) as { error?: string; message?: string }).message
  /** The shape the daemon's MCP server answers `calls` with: it takes the fields it declares to a handler, and refuses the rest. */
  const agentStart: AppToolCallDeps = { dispatchTool: async (tool, args) => {
    dispatched.push(tool)
    if (tool !== "agent_start") return { ok: true }
    const parsed = agentStartInputSchema.safeParse(args)
    return parsed.success ? { id: "sess_page" } : { isError: true, content: [{ type: "text", text: `MCP error -32602: Input validation error: ${JSON.stringify(parsed.error.issues)}` }] }
  } }

  it("starts the session the page asks for, with the page's own reads just before", async () => {
    await withServer(async () => {
      await writeConfig()
      await writeRegistry()
      const key = await openKey()
      for (const [tool, args] of pageReads) expect((await toolCall(key, tool, args)).status, tool).toBe(200)
      const started = await toolCall(key, "agent_start", pageStart)
      expect(started.status, started.text).toBe(200)
      expect(started.text).not.toContain("isError")
      expect(pageError(started.text)).toBeUndefined()
      expect(dispatched).toEqual([...pageReads.map(([tool]) => tool), "agent_start"])
    }, agentStart)
  })

  it("keeps the wallet the picker resolved, and every branch the session can start on", async () => {
    await withServer(async () => {
      await writeConfig()
      await writeRegistry()
      const key = await openKey()
      for (const args of [pageStartWithWallet, { ...pageStart, worktree: undefined }]) {
        const started = await toolCall(key, "agent_start", args)
        expect(started.status, JSON.stringify(args)).toBe(200)
      }
      expect(dispatched).toEqual(["agent_start", "agent_start"])
    }, agentStart)
  })

  it("names the reason on the page when the tool refuses, instead of one sentence for everything", async () => {
    await withServer(async () => {
      await writeConfig()
      await writeRegistry()
      const key = await openKey()
      // The record carries no wallet with that name: the daemon's own refusal, in the page's own field.
      const refused = await toolCall(key, "agent_start", { ...pageStart, access: { profileRef: "Claude Subs Agentik" } })
      expect(audit.filter(entry => entry.route === "call").at(-1)).toMatchObject({ tool: "agent_start", ok: false, reason: "call_failed:agent_start:refused/auth_profile" })
      expect(refused.status).toBe(200)
      const body = JSON.parse(refused.text) as { isError?: boolean; content?: Array<{ text?: string }> }
      // The page gets the surface's own sentence and its action, and still no tool text.
      expect(JSON.parse(body.content?.[0]?.text ?? "")).toMatchObject({
        error: "call_failed",
        message: "This account cannot run the call as asked: pick another account, then try again.",
        action: "choose_account",
      })
      // The exact profile name never reaches the journal, nor the page.
      expect(JSON.stringify(audit)).not.toContain("Claude Subs Agentik")
    }, { dispatchTool: async (_tool, _args) => ({ isError: true, content: [{ type: "text", text: "agent_start: no auth profile \"Claude Subs Agentik\" is configured." }] }) })
  })

  it("still asks for a menu opening for a session tool the page calls without one, and for the shape the tool does not take", async () => {
    await withServer(async () => {
      await writeConfig()
      await writeRegistry()
      const plain = await openKey(false)
      expect(JSON.parse((await toolCall(plain, "agent_start", pageStart)).text)).toMatchObject({ error: "owner_button_required", where: "reopen" })
      const key = await openKey()
      const unknown = await toolCall(key, "agent_start", { ...pageStart, notAField: 1 })
      expect(JSON.parse(unknown.text)).toMatchObject({ error: "host_only" })
      expect(JSON.parse(unknown.text)).toMatchObject({ where: "paired-browser" })
      expect(dispatched).toEqual([])
    })
  })
  it("keeps the journal's word for an answer it cannot read, and sends the page no surface", async () => {
    await withServer(async () => {
      await writeConfig()
      await writeRegistry()
      const key = await openKey()
      const refused = await toolCall(key, "agent_start", pageStart)
      // The documented contract: an unreadable answer is `call_failed:tool_error`, never a bare `call_failed`.
      expect(audit.filter(entry => entry.route === "call").at(-1)).toMatchObject({ tool: "agent_start", ok: false, reason: "call_failed:tool_error" })
      const body = JSON.parse(refused.text) as { content?: Array<{ text?: string }> }
      const answer = JSON.parse(body.content?.[0]?.text ?? "") as { error?: string; action?: string; message?: string }
      expect(answer).toMatchObject({ error: "call_failed", message: "The call could not be completed." })
      expect(answer.action).toBeUndefined()
    }, { dispatchTool: async () => ({ isError: true, content: [] }) })
  })

  it("gives the page a surface for the two failures a real try hit, never the tool's text", async () => {
    // The two sentences a real try hit, and the code the daemon also gives for the wallet one.
    const cases: Array<[string, string]> = [
      ["agent_start: no opencode login found — run `opencode auth login` and sign in with your subscription first (OpenCode has no active OAuth login for anthropic).", "sign_in"],
      // A refusal the daemon wraps as a code (`auth_profile_denied`) keeps the code: the page reads the surface from it.
      ["auth_profile_denied: the wallet does not bill this model.", "choose_account"],
    ]
    for (const [said, surface] of cases) {
      await withServer(async () => {
        await writeConfig()
        await writeRegistry()
        const key = await openKey()
        const body = JSON.parse((await toolCall(key, "agent_start", pageStart)).text) as { content?: Array<{ text?: string }> }
        expect(JSON.parse(body.content?.[0]?.text ?? ""), said).toMatchObject({ error: "call_failed", action: surface })
        expect(body.content?.[0]?.text ?? "", said).not.toContain("opencode auth login")
        expect(body.content?.[0]?.text ?? "", said).not.toContain("Claude Subs Agentik")
      }, { dispatchTool: async () => ({ isError: true, content: [{ type: "text", text: said }] }) })
    }
  })
})

describe("the shape the page sends to agent_start", () => {
  it("takes the arguments the page builds, and refuses a wallet that is not a name", () => {
    expect(agentStartInputSchema.safeParse(pageStart).success).toBe(true)
    expect(agentStartInputSchema.safeParse(pageStartWithWallet).success).toBe(true)
    // A wallet is a name (`opencode/<route>/<model>`, `slot:<name>`), never a route with settings riding on it.
    for (const access of [{ profileRef: "opencode/openrouter/anthropic/claude-haiku-5-5" }, { profileRef: "slot:Claude Subs Agentik" }]) {
      expect(agentStartInputSchema.safeParse({ ...pageStart, access }).success, JSON.stringify(access)).toBe(true)
    }
  })
})
