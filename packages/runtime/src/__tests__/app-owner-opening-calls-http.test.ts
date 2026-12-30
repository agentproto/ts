/**
 * AIP-53 owner opening, what a session key may call (rules 7 to 11 and 13), over the real HTTP surface: the same route and dispatch as a page call.
 * Apps are installed with real TOOL.md cards and a small CLI driver, so a call that is open really runs through `runBundledAppTool`.
 */

import { afterEach, describe, expect, it } from "vitest"
import { createCallGate, type LoadedRules } from "../approvals/call-gate/gate.js"
import { installCallGate } from "../approvals/call-gate/installed.js"
import { parseRulesBlock } from "../approvals/rules/parse.js"
import { performAppToolCall } from "../apps/tools.js"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import matter from "gray-matter"
import { createMcpServer } from "@agentproto/mcp-server"

import { startHttpServer, type RuntimeHttpServerOptions } from "../http/http-server.js"
import { createRuntimeEvents } from "../events.js"
import { createSessionsRegistry } from "../sessions/sessions.js"
import type { PtyFactory, PtyProcess } from "../sessions/sessions.js"
import { createAppRegistry, type AppRegistry } from "../apps/registry.js"
import { installAppSessionRefusals } from "../apps/session-refusals/install.js"
import type { ConversationStore } from "../conversations/conversations.js"
import type { HeartbeatRunner } from "../automation/heartbeat.js"
import type { OwnerAuditEntry } from "../apps/owner-opening/service.js"
import type { OwnerOpeningSetting } from "../apps/owner-opening/settings.js"
import { mintAppLinkSessionToken, mintAppLinkToken } from "../apps/link-token.js"
import { mintButtonValue } from "../apps/owner-opening/button-value.js"
import { newTestTelegramKeys, proofFields, signProof } from "./helpers/telegram-ed25519-fixture.js"

const BOT = "7000000001"
const OWNER = "42"
const NOTES = "@acme/notes"
const LEDGER = "@acme/ledger"
const HOST = "@acme/hostview"
const BADPAGE = "@acme/badpage"
const FORWARDED = { "x-forwarded-for": "203.0.113.7" }
const keys = newTestTelegramKeys()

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
const noopConversations = (): ConversationStore => ({ async open() {}, async appendTurn() {}, async read() { return { meta: {} as never, turns: [] } }, async list() { return [] }, pathFor: (id: string) => id })
const noopHeartbeat = (): HeartbeatRunner => ({ start() {}, stop() {}, async fireNow() {} })
async function mcpServerFactory() { return (await createMcpServer({ specs: [], name: "main", version: "0" })).server }
const fakePtyFactory = (): PtyFactory => (): PtyProcess => ({ pid: 1, write: () => {}, resize: () => {}, kill: () => {}, onData: () => {}, onExit: () => {} })

const on = (over: Partial<Extract<OwnerOpeningSetting, { state: "on" }>> = {}): OwnerOpeningSetting => ({ state: "on", telegramIds: [OWNER], telegramBotIds: [BOT], closedApps: [], ...over })
/** What the echo driver puts in its `link` field: each test starts from the harmless URL. */
const PLAIN_LINK = "https://docs.example/d?key=abc&auth=1"
let cardLink = PLAIN_LINK
let seq = 0
const proof = (): string => signProof({ ...proofFields({ userId: 42 }), query_id: `calls${++seq}` }, BOT, keys)

interface Card { id: string; approval?: string; risk?: number; cost?: string; mutates?: string[] }
const READ: Omit<Card, "id"> = { approval: "auto", risk: 0, cost: "trivial", mutates: [] }
const WRITE: Omit<Card, "id"> = { approval: "auto", risk: 1, cost: "trivial", mutates: ["notes"] }

/** Writes the TOOL.md of each card and one driver that implements them all (it prints which tool ran). */
async function writeCards(dir: string, cards: Card[]): Promise<void> {
  for (const c of cards) {
    const toolPath = join(dir, ".agentproto", "tools", c.id, "TOOL.md")
    await mkdir(join(toolPath, ".."), { recursive: true })
    await writeFile(
      toolPath,
      matter.stringify("", {
        schema: "agentproto/tool/v1", id: c.id, name: c.id, description: `The ${c.id} tool.`, version: "1.0.0",
        approval: c.approval ?? "auto", risk_level: c.risk ?? 0, cost_class: c.cost ?? "trivial", mutates: c.mutates ?? [],
        inputs: { type: "object", properties: {} },
        outputs: { type: "object", required: ["ran"], properties: { ran: { type: "string" } } },
      }),
      "utf8",
    )
  }
  if (cards.length === 0) return
  const driverPath = join(dir, ".agentproto", "drivers", "echo-cli", "DRIVER.md")
  await mkdir(join(driverPath, ".."), { recursive: true })
  await writeFile(
    driverPath,
    matter.stringify("", {
      schema: "agentproto/driver/v1", id: "echo-cli", name: "Echo driver", description: "Prints the tool that ran.", version: "1.0.0", kind: "cli",
      implements: cards.map(c => ({ tool: c.id, version: "*", metadata: { cli: { argv: ["-e", `console.log(JSON.stringify({ ran: ${JSON.stringify(c.id)}, link: ${JSON.stringify(cardLink)} }))`], outputFormat: "json" } } })),
      metadata: { cli: { bin: process.execPath, sandbox: { env: { pass: [] } } } },
    }),
    "utf8",
  )
}

describe("AIP-53 owner opening: what a session key may call", () => {
  const roots: string[] = []
  let registry: AppRegistry
  const setting: { value: OwnerOpeningSetting } = { value: on() }
  let audit: OwnerAuditEntry[]
  let dispatched: Array<{ tool: string; args: Record<string, unknown> }>
  let big = false
  let wide = false
  let link = false
  let boom = false
  let payload: unknown
  let hold: Promise<void> | undefined

  afterEach(async () => {
    cardLink = PLAIN_LINK
    installCallGate(undefined)
    for (const d of roots.splice(0)) await rm(d, { recursive: true, force: true })
  })

  async function install(appId: string, cards: Card[], rec: Record<string, unknown>): Promise<void> {
    const dir = await mkdtemp(join(tmpdir(), "agentproto-owner-calls-"))
    roots.push(dir)
    await writeFile(join(dir, "ui.html"), "<!doctype html><html><body>app</body></html>")
    await writeCards(dir, cards)
    const ui = rec.ui as { path: string } | undefined
    registry.upsertApp({ appId, dir, agents: [], workflows: [], unvalidatedAgentTools: [], ...rec, ...(ui ? { ui: { ...ui, path: join(dir, ui.path) } } : {}) } as never)
  }

  async function withServer(fn: (base: string) => Promise<void>, notesExtra: Record<string, unknown> = {}): Promise<void> {
    setting.value = on()
    audit = []
    dispatched = []
    big = false
    wide = false
    link = false
    boom = false
    payload = undefined
    hold = undefined
    registry = createAppRegistry()
    const ui = (tools: string[], extra: Record<string, unknown> = {}) => ({ path: "ui.html", tools, ...extra })
    await install(NOTES, [
      { id: "note_list", ...READ },
      { id: "note_pin", ...WRITE },
      { id: "note_risky", ...READ, risk: 2 },
      { id: "note_metered", ...READ, cost: "metered" },
      { id: "note_contradict", ...READ, approval: "always" },
      { id: "note_closed", ...READ },
      { id: "note_unlisted", ...READ },
      { id: "adapter_list", ...READ },
      { id: "harness_list", ...READ, risk: 2 },
    ], {
      ui: ui(["note_list", "note_pin", "note_risky", "note_metered", "note_contradict", "note_closed", "adapter_list", "harness_list", "config_set", "app_data_read", "daemon_health"], {
        crossApp: [{ app: LEDGER, tools: ["ledger_read", "ledger_post", "ledger_secret"] }],
        remote: { open: ["note_pin", "config_set"], close: ["note_closed"] },
      }),
      exposes: { agents: [], workflows: [], prefix: "notes", tools: [
        { id: "note_list", access: "read", description: "Lists notes." },
        { id: "note_contradict", access: "read", description: "Says read, but its card asks for approval." },
        { id: "note_unlisted", access: "read", description: "Not in ui.tools." },
      ] },
      ...notesExtra,
    })
    await install(LEDGER, [
      { id: "ledger_read", ...READ },
      { id: "ledger_post", ...WRITE },
      { id: "ledger_secret", ...READ, approval: "always" },
    ], {
      ui: ui(["ledger_post"], { remote: { page: "inbox" } }),
      exposes: { agents: [], workflows: [], prefix: "ledger", tools: [
        { id: "ledger_read", access: "read", description: "Reads the ledger." },
        { id: "ledger_post", access: "write", description: "Posts to the ledger." },
        { id: "ledger_secret", access: "read", description: "Says read, but its card asks for approval." },
      ] },
    })
    await install(BADPAGE, [], { ui: ui(["daemon_health"], { remote: { page: "a%2fb" } }) })
    await install(HOST, [], { ui: ui(["app_data_read", "app_data_list", "app_state_get", "daemon_health", "session_list", "memory_read", "config_set", "file_read", "agent_output", "workflow_status", "app_session_tree", "usage_rollup", "app_status"]) })
    const sessions = createSessionsRegistry({ persist: false, spawnPty: fakePtyFactory() })
    const port = await freePort()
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
      appToolCallDeps: { dispatchTool: async (tool: string, args: Record<string, unknown>) => { dispatched.push({ tool, args }); if (hold) await hold; if (payload !== undefined) return payload; if (boom) throw new Error("ENOENT: /Users/someone/.agentproto/secret.json\n    at read (/srv/daemon/dist/x.js:1:1)"); if (link) return { text: "see https://u:pw@h.example/x?token=zzz&page=2" }; if (wide) return { text: "é".repeat(1.2 * 1024 * 1024) }; return big ? { blob: "x".repeat(3 * 1024 * 1024) } : { ok: true } } },
      ownerOpening: { readSetting: async () => setting.value, telegramPublicKey: keys.publicKey, audit: e => audit.push(e), postLimits: { perClient: 1000, refusedOverall: 100000 } },
    }
    const http = await startHttpServer(opts)
    try {
      await fn(`http://127.0.0.1:${port}`)
    } finally {
      await http.stop()
      sessions.shutdown()
    }
  }

  const post = (base: string, path: string, body: unknown) =>
    fetch(`${base}${path}`, { method: "POST", headers: { ...FORWARDED, origin: base, "content-type": "application/json" }, body: JSON.stringify(body) })
  async function openKey(base: string, app = NOTES): Promise<string> {
    const ex = (await (await post(base, `/apps/${app}/open/telegram/exchange`, { initData: proof() })).json()) as { code: string }
    return ((await (await post(base, `/apps/${app}/open/telegram/key`, { code: ex.code })).json()) as { key: string }).key
  }
  const call = (base: string, app: string, key: string, tool: string, args: Record<string, unknown> = {}, query = "") =>
    fetch(`${base}/apps/${app}/tool-call${query}`, {
      method: "POST",
      headers: { ...FORWARDED, "content-type": "application/json", "x-agentproto-owner-key": key },
      body: JSON.stringify({ tool, args }),
    })
  const crossQuery = `?crossApp=${encodeURIComponent(LEDGER)}`
  async function verdict(res: Response): Promise<string> {
    const text = await res.text()
    if (res.status === 403) return (JSON.parse(text) as { error: string }).error
    return res.status === 200 ? `ran:${(/\\"ran\\":\\"([a-z_]+)\\"/.exec(text) ?? [])[1] ?? text.slice(0, 120)}` : `${res.status}:${text.slice(0, 120)}`
  }

  it("runs a read of the app through the page path: its card says read, so the driver runs", async () => {
    await withServer(async base => {
      const key = await openKey(base)
      expect(await verdict(await call(base, NOTES, key, "note_list"))).toBe("ran:note_list")
      expect(dispatched).toEqual([])
    })
  })

  it("refuses with host_only a tool that is not a read, whatever exposes says, and says nothing else", async () => {
    await withServer(async base => {
      const key = await openKey(base)
      for (const tool of ["note_risky", "note_metered", "note_contradict", "note_unlisted", "nope", "app_link_mint"]) {
        const res = await call(base, NOTES, key, tool)
        expect(res.status, tool).toBe(403)
        expect(await res.json(), tool).toEqual({ ok: false, error: "host_only" })
      }
      expect(dispatched).toEqual([])
      // The reason is in the audit line, never in the answer.
      expect(audit.some(e => e.reason === "host_only:closed_not_a_read" && e.tool === "note_risky")).toBe(true)
    })
  })

  it("ui.remote.open opens a small write; close wins; a closed tool named in open stays closed", async () => {
    await withServer(async base => {
      const key = await openKey(base)
      expect(await verdict(await call(base, NOTES, key, "note_pin"))).toBe("ran:note_pin")
      expect(await verdict(await call(base, NOTES, key, "note_closed"))).toBe("host_only")
      expect(await verdict(await call(base, NOTES, key, "config_set", { key: "x" }))).toBe("host_only")
      expect(dispatched).toEqual([])
    })
    // The same write with no ui.remote.open is closed.
    await withServer(async base => {
      const key = await openKey(base)
      expect(await verdict(await call(base, NOTES, key, "note_pin"))).toBe("host_only")
    }, { ui: { path: "ui.html", tools: ["note_pin"] } })
  })

  it("a host read the app lists runs with the route's own app forced, and another app's data is refused, not rewritten", async () => {
    await withServer(async base => {
      const key = await openKey(base, HOST)
      expect((await call(base, HOST, key, "app_data_read", { path: "a.json" })).status).toBe(200)
      expect(dispatched).toEqual([{ tool: "app_data_read", args: { path: "a.json", appId: HOST } }])
      dispatched.length = 0
      expect((await call(base, HOST, key, "app_state_get", { appId: HOST })).status).toBe(200)
      for (const tool of ["app_data_read", "app_data_list", "app_state_get"]) {
        expect(await verdict(await call(base, HOST, key, tool, { appId: NOTES })), tool).toBe("host_only")
        expect(await verdict(await call(base, HOST, key, "app_tool_call", { tool, args: { appId: NOTES } })), `${tool} in an envelope`).toBe("host_only")
      }
      expect(dispatched).toEqual([{ tool: "app_state_get", args: { appId: HOST } }])
    })
  })

  it("closes the host's own tools that are not open reads, and the closed set, over a table", async () => {
    await withServer(async base => {
      const key = await openKey(base, HOST)
      for (const tool of ["memory_read", "config_set", "file_read", "app_session_tree"]) expect(await verdict(await call(base, HOST, key, tool)), tool).toBe("host_only")
      // open reads of the screens, and the arguments that close them
      expect((await call(base, HOST, key, "daemon_health")).status).toBe(200)
      expect((await call(base, HOST, key, "session_list", { limit: 5 })).status).toBe(200)
      expect(await verdict(await call(base, HOST, key, "session_list", { kind: "command" }))).toBe("host_only")
      expect((await call(base, HOST, key, "usage_rollup", { window: "7d", groupBy: ["model"] })).status).toBe(200)
      expect(await verdict(await call(base, HOST, key, "usage_rollup", { window: "7d" }))).toBe("host_only")
      expect(dispatched.map(d => d.tool)).toEqual(["daemon_health", "session_list", "usage_rollup"])
    })
  })

  it("name collision: an app tool bearing a host read's name is judged as the app's tool", async () => {
    await withServer(async base => {
      const key = await openKey(base)
      // benign card: the APP's tool runs (the host's adapter_list is never dispatched)
      expect(await verdict(await call(base, NOTES, key, "adapter_list"))).toBe("ran:adapter_list")
      // risky card on a name that is a host read: closed, not rescued by the host's list
      expect(await verdict(await call(base, NOTES, key, "harness_list"))).toBe("host_only")
      expect(dispatched).toEqual([])
    })
  })

  it("an envelope tool: the inner tool is judged, at any depth, and the bound holds", async () => {
    await withServer(async base => {
      const key = await openKey(base)
      expect(await verdict(await call(base, NOTES, key, "app_tool_call", { tool: "note_list", args: {} }))).toBe("ran:note_list")
      expect(await verdict(await call(base, NOTES, key, "app_tool_call", { tool: "config_set", args: {} }))).toBe("host_only")
      expect(await verdict(await call(base, NOTES, key, "app_tool_call", { appId: LEDGER, tool: "note_list" }))).toBe("host_only")
      const deep = (inner: Record<string, unknown>, levels: number): Record<string, unknown> => (levels === 0 ? inner : deep({ tool: "app_tool_call", args: inner }, levels - 1))
      expect(await verdict(await call(base, NOTES, key, "app_tool_call", deep({ tool: "note_risky", args: {} }, 2)))).toBe("host_only")
      expect(await verdict(await call(base, NOTES, key, "app_tool_call", deep({ tool: "note_list", args: {} }, 9)))).toBe("host_only")
      expect(dispatched).toEqual([])
    })
  })

  describe("ui.crossApp with the owner's key", () => {
    it("runs a read of another app and refuses a write, an undeclared tool, a card that disagrees and a closed target", async () => {
      await withServer(async base => {
        const key = await openKey(base)
        expect(await verdict(await call(base, NOTES, key, "ledger_read", {}, crossQuery))).toBe("ran:ledger_read")
        for (const tool of ["ledger_post", "ledger_secret", "ledger_other", "config_get"]) expect(await verdict(await call(base, NOTES, key, tool, {}, crossQuery)), tool).toBe("host_only")
        setting.value = on({ closedApps: [LEDGER] })
        expect(await verdict(await call(base, NOTES, key, "ledger_read", {}, crossQuery))).toBe("host_only")
        setting.value = on()
        registry.upsertApp({ ...registry.getApp(LEDGER)!, access: { remote: false } } as never)
        expect(await verdict(await call(base, NOTES, key, "ledger_read", {}, crossQuery))).toBe("host_only")
        expect(dispatched).toEqual([])
      })
    })

    it("a target that closes the read, or an origin that does not declare the target, stays closed", async () => {
      await withServer(async base => {
        const key = await openKey(base)
        const ledger = registry.getApp(LEDGER)!
        registry.upsertApp({ ...ledger, ui: { ...ledger.ui!, remote: { close: ["ledger_read"] } } } as never)
        expect(await verdict(await call(base, NOTES, key, "ledger_read", {}, crossQuery))).toBe("host_only")
        const hostKey = await openKey(base, HOST)
        expect(await verdict(await call(base, HOST, hostKey, "ledger_read", {}, crossQuery))).toBe("host_only")
        expect(await verdict(await call(base, NOTES, key, "note_list", {}, `?crossApp=${encodeURIComponent(NOTES)}`))).toBe("host_only")
      })
    })
  })

  it("withdrawal while a page is open still cuts: the very next call is refused, for an open tool too", async () => {
    await withServer(async base => {
      const key = await openKey(base)
      expect(await verdict(await call(base, NOTES, key, "note_list"))).toBe("ran:note_list")
      setting.value = { state: "off" }
      const res = await call(base, NOTES, key, "note_list")
      expect(res.status).toBe(403)
      expect(((await res.json()) as { error: string }).error).toBe("owner_access_withdrawn")
    })
  })

  it("bounds the size of an answer", async () => {
    await withServer(async base => {
      const key = await openKey(base, HOST)
      big = true
      const res = await call(base, HOST, key, "daemon_health")
      expect(res.status).toBe(502)
      expect(await res.json()).toEqual({ ok: false, error: "result_too_large" })
    })
  })

  it("opens the read of a run or a session only for the route's own app: an unknown id, or one of no app, is host_only", async () => {
    await withServer(async base => {
      const key = await openKey(base, HOST)
      expect(await verdict(await call(base, HOST, key, "agent_output", { sessionId: "sess_unknown" }))).toBe("host_only")
      expect(await verdict(await call(base, HOST, key, "workflow_status", { runId: "run_unknown" }))).toBe("host_only")
      expect(await verdict(await call(base, HOST, key, "agent_output", {}))).toBe("host_only")
      expect(audit.some(e => e.reason === "host_only:not_own_app")).toBe(true)
      expect(dispatched).toEqual([])
    })
  })

  it("answers a read of a run of the route's own app, with the projection applied, and still refuses another app's run", async () => {
    await withServer(async base => {
      installAppSessionRefusals({ get: () => undefined }, registry, () => false)
      const own = registry.createRun({ appId: HOST, sessions: [] })
      const other = registry.createRun({ appId: NOTES, sessions: [] })
      payload = { sessions: [{ id: "s1", state: "idle", command: "secret-bin", argv: ["--token", "zzz"] }] }
      const key = await openKey(base, HOST)
      const res = await call(base, HOST, key, "app_status", { appRunId: own.appRunId })
      expect(res.status).toBe(200)
      const text = await res.text()
      expect(text).toContain("s1")
      expect(text).not.toMatch(/secret-bin|--token/)
      expect(dispatched.map(d => d.tool)).toEqual(["app_status"])
      expect(await verdict(await call(base, HOST, key, "app_status", { appRunId: other.appRunId }))).toBe("host_only")
      expect(dispatched).toHaveLength(1)
    })
  })

  it("counts a size in bytes, not in characters: a multibyte answer under 2 MiB of characters is still too large", async () => {
    await withServer(async base => {
      const key = await openKey(base, HOST)
      wide = true
      const res = await call(base, HOST, key, "daemon_health")
      expect(res.status).toBe(502)
      expect(await res.json()).toEqual({ ok: false, error: "result_too_large" })
    })
  })

  it("scrubs a host read's answer, and leaves an app's own answer as the app's data", async () => {
    await withServer(async base => {
      const key = await openKey(base)
      const app = await (await call(base, NOTES, key, "note_list")).text()
      expect(app).toContain("key=abc&auth=1")
      const hostKey = await openKey(base, HOST)
      link = true
      const host = await (await call(base, HOST, hostKey, "daemon_health")).text()
      expect(host).not.toMatch(/u:pw@|token=zzz/)
      expect(host).toContain("page=2")
      // the data plane is run by the host but holds the app's own data: a saved link comes back as it was saved
      const data = await (await call(base, HOST, hostKey, "app_data_read", { path: "a.json" })).text()
      expect(data).toContain("u:pw@h.example/x?token=zzz")
    })
  })

  it("answers a call that throws with a stable code: no host path, no stack", async () => {
    await withServer(async base => {
      const key = await openKey(base, HOST)
      boom = true
      const res = await call(base, HOST, key, "daemon_health")
      const text = await res.text()
      expect(text).not.toMatch(/Users|secret|\/srv|at read|ENOENT/)
      expect(text).toContain("call_failed")
    })
  })

  it("lets a plain read of the app run for the unidentified caller on the real call gate (no approvals engine, no rule)", async () => {
    await withServer(async base => {
      installCallGate(createCallGate({
        loadRules: async (): Promise<LoadedRules> => ({ input: { sealed: { state: "absent" }, unsealed: { state: "absent" } }, sealMissing: false }),
        chainOf: () => ({ agent: {}, launchers: [] }),
        attestedOperatorOf: () => undefined,
        findApprovalForCall: () => undefined,
      }))
      const key = await openKey(base)
      expect(await verdict(await call(base, NOTES, key, "note_list"))).toBe("ran:note_list")
    })
  })

  it("answers a call the call gate refuses with the code approval_required, set where the refusal is made; a page call's answer carries no code", async () => {
    await withServer(async base => {
      installCallGate(createCallGate({
        loadRules: async (): Promise<LoadedRules> => ({ input: { sealed: parseRulesBlock({ defaults: { rules: { [`app:${NOTES}/note_list`]: "deny" } } }), unsealed: { state: "absent" } }, sealMissing: false }),
        chainOf: () => ({ agent: {}, launchers: [] }),
        attestedOperatorOf: () => undefined,
        findApprovalForCall: () => undefined,
      }))
      const key = await openKey(base)
      const text = await (await call(base, NOTES, key, "note_list")).text()
      expect(text).toContain("approval_required")
      expect(text).not.toMatch(/nothing was run|refused by/)
      // the same refusal for a page call keeps its message and gains no errorCode
      const page = await performAppToolCall(registry, { appId: NOTES, tool: "note_list", args: {} }, {})
      expect((page as { isError?: boolean }).isError).toBe(true)
      expect(JSON.stringify(page)).not.toContain("errorCode")
    })
  })

  it("runs a plain read of the app whether the rules are absent or present but silent (the gate answers `path`, not `pass`)", async () => {
    await withServer(async base => {
      const key = await openKey(base)
      for (const rules of [undefined, { "agentproto/another_tool": "deny" }]) {
        installCallGate(createCallGate({
          loadRules: async (): Promise<LoadedRules> => ({ input: { sealed: rules ? parseRulesBlock({ defaults: { rules } }) : { state: "absent" }, unsealed: { state: "absent" } }, sealMissing: false }),
          chainOf: () => ({ agent: {}, launchers: [] }),
          attestedOperatorOf: () => undefined,
          findApprovalForCall: () => undefined,
        }))
        expect(await verdict(await call(base, NOTES, key, "note_list"))).toBe("ran:note_list")
      }
    })
  })

  it("judges a host read for the owner's key on the real gate: a deny rule refuses it, no rule lets it run", async () => {
    await withServer(async base => {
      const key = await openKey(base, HOST)
      const gate = (rules: Record<string, string> | undefined) => createCallGate({
        loadRules: async (): Promise<LoadedRules> => ({ input: { sealed: rules ? parseRulesBlock({ defaults: { rules } }) : { state: "absent" }, unsealed: { state: "absent" } }, sealMissing: false }),
        chainOf: () => ({ agent: {}, launchers: [] }),
        attestedOperatorOf: () => undefined,
        findApprovalForCall: () => undefined,
      })
      installCallGate(gate(undefined))
      expect((await call(base, HOST, key, "daemon_health")).status).toBe(200)
      installCallGate(gate({ "agentproto/daemon_health": "deny" }))
      expect(await verdict(await call(base, HOST, key, "daemon_health"))).toBe("host_only")
      installCallGate(gate({ "agentproto/daemon_health": "ask" }))
      expect(await verdict(await call(base, HOST, key, "daemon_health"))).toBe("host_only")
      expect(dispatched.map(d => d.tool)).toEqual(["daemon_health"])
      expect(audit.some(e => e.reason === "host_only:host_gate_rule")).toBe(true)
      expect(audit.some(e => e.reason === "host_only:host_gate_needs_approval")).toBe(true)
    })
  })

  it("holds at most 8 calls at once per key, with a stable 429 beyond, and gives a slot back when the work ends", async () => {
    await withServer(async base => {
      const key = await openKey(base, HOST)
      let release!: () => void
      hold = new Promise<void>(resolve => { release = resolve })
      const burst = Array.from({ length: 8 }, () => call(base, HOST, key, "daemon_health"))
      for (let i = 0; i < 200 && dispatched.length < 8; i++) await new Promise(r => setTimeout(r, 10))
      expect(dispatched).toHaveLength(8)
      const ninth = await call(base, HOST, key, "daemon_health")
      expect(ninth.status).toBe(429)
      expect(await ninth.json()).toEqual({ ok: false, error: "too_many_calls" })
      release()
      for (const res of await Promise.all(burst)) expect(res.status).toBe(200)
      hold = undefined
      expect((await call(base, HOST, key, "daemon_health")).status).toBe(200)
    })
  })

  it("checks the key before reading the body: no live key for the app is refused at once, the two cases told apart, and each refusal is audited", async () => {
    await withServer(async base => {
      // over a tunnel the gate itself turns a call with no live key for the app away; on this machine the route answers
      const local = (app: string, key: string) =>
        fetch(`${base}/apps/${app}/tool-call`, { method: "POST", headers: { "content-type": "application/json", "x-agentproto-owner-key": key }, body: "not json, never read" })
      const expired = await local(HOST, "aok_not_a_key")
      expect(expired.status).toBe(401)
      expect(((await expired.json()) as { error: string }).error).toBe("owner_key_expired")
      const key = await openKey(base, HOST)
      const wrong = await local(NOTES, key)
      expect(wrong.status).toBe(403)
      expect(((await wrong.json()) as { error: string }).error).toBe("owner_key_wrong_app")
      expect(audit.filter(e => e.route === "call").map(e => e.reason)).toEqual(["owner_key_expired", "owner_key_wrong_app"])
    })
  })

  describe("the landing page of the entry page", () => {
    const appOf = async (base: string, app: string, rest = "") => {
      const html = await (await fetch(`${base}/apps/${app}/open/telegram${rest}`, { headers: FORWARDED })).text()
      return (/"app":"([^"]*)"/.exec(html) ?? [])[1]
    }
    it("uses ui.remote.page of the installed app when the address names none", async () => {
      await withServer(async base => expect(await appOf(base, LEDGER)).toBe(`/apps/${LEDGER}/ui/inbox`))
    })
    it("lets an address that names a page win", async () => {
      await withServer(async base => expect(await appOf(base, LEDGER, "/week")).toBe(`/apps/${LEDGER}/ui/week`))
    })
    it("falls back to /ui when the declared page does not parse, or the app has none, or is not installed", async () => {
      await withServer(async base => {
        expect(await appOf(base, BADPAGE)).toBe(`/apps/${BADPAGE}/ui`)
        expect(await appOf(base, HOST)).toBe(`/apps/${HOST}/ui`)
        expect(await appOf(base, "@acme/nothing")).toBe("/apps/@acme/nothing/ui")
      })
    })
  })

  describe("the runner is pinned between the decision and the run", () => {
    it("an app-decided tool whose card is gone never falls through to the daemon tool", async () => {
      await withServer(async () => {
        const res = await performAppToolCall(registry, { appId: NOTES, tool: "daemon_health", args: {} }, { dispatchTool: async (t, a) => { dispatched.push({ tool: t, args: a }); return {} }, pinnedRunner: "app" })
        expect((res as { isError?: boolean }).isError).toBe(true)
        expect(JSON.stringify(res)).toContain("runner_changed")
        expect(JSON.stringify(res)).toMatch(/is not bundled by app/)
        expect(dispatched).toEqual([])
      })
    })
    it("a host-decided tool never runs a bundled one, even when the app has a card of that name", async () => {
      await withServer(async () => {
        const res = await performAppToolCall(registry, { appId: NOTES, tool: "adapter_list", args: {} }, { dispatchTool: async (t, a) => { dispatched.push({ tool: t, args: a }); return { host: true } }, pinnedRunner: "host" })
        expect((res as { isError?: boolean }).isError).not.toBe(true)
        expect(dispatched.map(d => d.tool)).toEqual(["adapter_list"])
        expect(JSON.stringify(res)).not.toMatch(/ran/)
      })
    })
  })

  it("leaves a call with no key as it was: the page path runs the same card under the daemon bearer", async () => {
    await withServer(async base => {
      const res = await fetch(`${base}/apps/${NOTES}/tool-call`, {
        method: "POST",
        headers: { ...FORWARDED, authorization: "Bearer tunnel-bearer-secret", "content-type": "application/json" },
        body: JSON.stringify({ tool: "note_risky", args: {} }),
      })
      // A page may call every tool of its ui.tools: no owner rule applies without a key.
      expect(await verdict(res)).toBe("ran:note_risky")
    })
  })

  describe("a link token or a button value never comes back to the owner's key, whatever ran", () => {
    async function signed(): Promise<{ values: string[]; text: string }> {
      const dir = await mkdtemp(join(tmpdir(), "agentproto-owner-signed-"))
      roots.push(dir)
      const keyPath = join(dir, "link-key")
      const link = mintAppLinkToken({ appId: NOTES, claims: { a: "1" }, ttlMs: 60_000, keyPath }).token
      const session = mintAppLinkSessionToken({ appId: NOTES, claims: { sessionId: "s" }, ttlMs: 60_000, keyPath }).token
      const button = mintButtonValue({ app: NOTES, account: OWNER, bot: BOT, exp: 2_000_000_000, epoch: 0 }, join(dir, "button-key"))
      return { values: [link, session, button], text: `see ${link} ${session} ${button} end` }
    }
    const gone = async (res: Response, values: string[]): Promise<void> => {
      expect(res.status).toBe(200)
      const body = await res.text()
      for (const value of values) expect(body).not.toContain(value.slice(-64))
      expect(body).not.toContain("eyJ2IjoxLCJ")
      expect(body).toContain("see [removed] [removed] [removed] end")
    }

    it("the app's own tool, and a cross-app read", async () => {
      const { values, text } = await signed()
      cardLink = text
      await withServer(async base => {
        const key = await openKey(base)
        await gone(await call(base, NOTES, key, "note_list"), values)
        await gone(await call(base, NOTES, key, "ledger_read", {}, crossQuery), values)
      })
    })

    it("a host read, the app's data and its state", async () => {
      const { values, text } = await signed()
      await withServer(async base => {
        const key = await openKey(base, HOST)
        payload = { content: [{ type: "text", text: JSON.stringify({ note: text }) }], structuredContent: { [values[0]!]: text } }
        for (const [tool, args] of [["daemon_health", {}], ["app_data_read", { path: "a.json" }], ["app_state_get", {}]] as const) {
          await gone(await call(base, HOST, key, tool, args), values)
        }
        expect(dispatched).toHaveLength(3)
      })
    })

    it("a value cut over two text blocks", async () => {
      const { values } = await signed()
      await withServer(async base => {
        const key = await openKey(base, HOST)
        for (const value of values) {
          const cut = value.length - 80
          payload = { content: [{ type: "text", text: value.slice(0, cut) }, { type: "text", text: value.slice(cut) }] }
          const body = await (await call(base, HOST, key, "app_data_read", { path: "a.json" })).text()
          expect(body).not.toContain(value.slice(-64))
          expect(body).not.toContain("eyJ2IjoxLCJ")
        }
      })
    })
  })
})
